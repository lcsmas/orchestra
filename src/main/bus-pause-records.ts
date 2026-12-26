// Bilan de pause — the `pause_records` half of the fleet Pause (#252 D1b, ADR 0003, schema =
// MIGRATIONS[9], frozen by D1a). One row per member per trap, written by the HOST TRAP
// (src/main/pause-trap.ts) and read by `orchestra run status`. `run_id` is the pause CARRIER
// (the run `run resume` lifts); the member's own run is `activity.memberRun`.
//
// `activity` is a JSON object (shape: PauseRecordActivity), `killed_json` a KillReport, both
// stored as TEXT so the frozen schema never changes.

import type { BusDb } from './bus.ts';
import { runSubtreeIds, type RunPauseInfo } from './bus-pause.ts';
import { parseSwitches } from '../shared/bus-switches.ts';
import type { PauseRecordContainers } from '../shared/pause-containers.ts';
import type { LeftoverReport } from '../shared/pause-leftovers.ts';

/** What the member was doing when the Pause took effect + what the trap did (all optional but `surface`). */
/** One process of the pausing call's ancestry (the CLI records it at pause time; the trap re-verifies pid + start-time against the live CLI). */
export interface PauseOriginProc {
  pid: number;
  ppid: number;
  startTicks: number;
  comm: string;
}

/** Reserved `pause_records.ws_id` of the row carrying the pausing call's process chain (the frozen schema has no column for it). Never a member. */
export const PAUSE_ORIGIN_WS = '__pause_origin__';

export interface PauseRecordActivity {
  /** `'pty'` left with the agent PTY (#233, #378): no stored row carries it, and `run status` reads only `'none'`. */
  surface: 'sdk' | 'none' | 'remote';
  memberRun?: string;
  status?: string;
  turnRunning?: boolean;
  interrupt?: 'interrupted' | 'idle' | 'no-session' | 'attached-then-interrupted' | 'failed' | 'unresponsive' | 'exempt' | 'skipped';
  /** `input`: a one-line summary of the call's input (the Bash command) — what the interrupt ABORTED (#255 M2); null/absent = not recorded (a row written before the field existed). */
  inFlightTools?: Array<{ tool: string | null; toolUseId: string | null; sinceMs: number | null; input?: string | null }>;
  bgTasks?: Array<{ id: string; type?: string; description: string; status: string }>;
  lastTask?: string;
  branch?: string | null;
  head?: string | null;
  changed?: { modified: number; added: number; deleted: number };
  skippedLarge?: Array<{ path: string; bytes: number; reason?: 'file-cap' | 'total-cap'; files?: number }>;
  /** The snapshot did not finish (`git add` exceeded its timeout on a very large untracked tree): NO ref was written; the pause went on (interrupt + kill). */
  snapshotIncomplete?: 'timeout';
  /** Entries left out in total (`skippedLarge` keeps only the largest 200). */
  skippedLargeCount?: number;
  /** Caveats about what IS in the ref (oversize files git < 2.25 could not exclude): captured, not "not captured". */
  snapshotNotes?: string[];
  /** Files the snapshot could not read (everything else is in the ref). */
  snapshotWarnings?: string[];
  submodules?: Array<{ path: string; ref: string | null; dirty: boolean; error?: string }>;
  /** `pauser`: the member whose CLI is a process ancestor of the `orchestra run pause` call keeps its turn and the tool tree containing that call
   *  (snapshot + row; its other trees ARE killed). Keyed on process ancestry, never on the `--as` handle (review F5). */
  exempt?: 'pauser';
  /** The CLI identity (pid + /proc start-time) that PROVED the pauser: a later attempt whose probe flakes keeps the exemption while this CLI is unreadable (round-3 F2). */
  pauserCli?: { pid: number; startTicks: number };
  /** Only on the reserved {@link PAUSE_ORIGIN_WS} row: the process chain of the `orchestra run pause` call, captured by the CLI at pause time. */
  origin?: { chain: PauseOriginProc[] };
  /** How many attempts skipped the interrupt because the CLI could not be proven (bounded: the pauser cannot be ruled out forever — round-3 F2). */
  interruptDeferrals?: number;
  /** Processes killed by an EARLIER pause-time attempt that stayed incomplete (e.g. the CLI vanished mid-kill) — `killed_json` stays NULL until a retry completes, so they are kept here (round-3 F5). */
  earlierKilled?: Array<{ pid: number; cmd: string; signal: string; outcome: string; via?: string; cwd?: string | null; evidence?: string }>;
  /** Free-text trail: turn starts observed while paused, partial failures. */
  notes?: string[];
  /** #292 (ledger #295 FI-1.6): the attributed containers a Pause dure stopped for this member and what the Reprise did with them — JSON in `activity`, no migration. */
  containers?: PauseRecordContainers;
  /** #325 (ledger #329 FI-1 v1.4): the Reliquats — processes of the member's kernel scope that left its session's tree — a Pause dure killed for this member. Absent = the member has no tracked scope (nothing was looked at). JSON in `activity`, no migration. */
  reliquats?: LeftoverReport;
  /** Processes the TURN OBSERVER (a CLI-started turn while paused) killed — kept apart from `killed_json`, which belongs to the pause-time trap
   *  (a non-NULL `killed_json` means "this member's trap is complete"). */
  observerKilled?: Array<{ pid: number; cmd: string; signal: string; outcome: string; via?: string; cwd?: string | null; evidence?: string }>;
}

export interface PauseRecordRow {
  id: number;
  runId: string;
  wsId: string;
  pausedAt: number;
  activity: PauseRecordActivity | null;
  snapshotRef: string | null;
  dirty: boolean | null;
  killed: unknown | null;
  error: string | null;
  createdAt: number;
}

interface RawRow {
  id: number;
  run_id: string;
  ws_id: string;
  paused_at: number;
  activity: string | null;
  snapshot_ref: string | null;
  dirty: number | null;
  killed_json: string | null;
  error: string | null;
  created_at: number;
}

function parse<T>(s: string | null): T | null {
  if (s === null || s === undefined) return null;
  try {
    return JSON.parse(s) as T;
  } catch {
    return null;
  }
}

function toRow(r: RawRow): PauseRecordRow {
  return {
    id: Number(r.id),
    runId: r.run_id,
    wsId: r.ws_id,
    pausedAt: Number(r.paused_at),
    activity: parse<PauseRecordActivity>(r.activity),
    snapshotRef: r.snapshot_ref ?? null,
    dirty: r.dirty === null || r.dirty === undefined ? null : Number(r.dirty) !== 0,
    killed: parse<unknown>(r.killed_json),
    error: r.error ?? null,
    createdAt: Number(r.created_at),
  };
}

export interface PauseRecordInput {
  runId: string;
  wsId: string;
  pausedAt: number;
  activity: PauseRecordActivity | null;
  snapshotRef: string | null;
  dirty: boolean | null;
  killed: unknown | null;
  error: string | null;
}

export function insertPauseRecord(db: BusDb, r: PauseRecordInput, now = Date.now()): number {
  const info = db
    .prepare(
      `INSERT INTO pause_records (run_id, ws_id, paused_at, activity, snapshot_ref, dirty, killed_json, error, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      r.runId,
      r.wsId,
      r.pausedAt,
      r.activity === null ? null : JSON.stringify(r.activity),
      r.snapshotRef,
      r.dirty === null ? null : r.dirty ? 1 : 0,
      r.killed === null ? null : JSON.stringify(r.killed),
      r.error,
      now,
    );
  return Number(info.lastInsertRowid);
}

export function updatePauseRecord(db: BusDb, id: number, patch: Partial<Omit<PauseRecordInput, 'runId' | 'wsId' | 'pausedAt'>>): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  if ('activity' in patch) {
    sets.push('activity = ?');
    vals.push(patch.activity === null ? null : JSON.stringify(patch.activity));
  }
  if ('snapshotRef' in patch) {
    sets.push('snapshot_ref = ?');
    vals.push(patch.snapshotRef);
  }
  if ('dirty' in patch) {
    sets.push('dirty = ?');
    vals.push(patch.dirty === null ? null : patch.dirty ? 1 : 0);
  }
  if ('killed' in patch) {
    sets.push('killed_json = ?');
    vals.push(patch.killed === null ? null : JSON.stringify(patch.killed));
  }
  if ('error' in patch) {
    sets.push('error = ?');
    vals.push(patch.error);
  }
  if (sets.length === 0) return;
  db.prepare(`UPDATE pause_records SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
}

/** The member's Bilan row for THIS pause (carrier + `paused_at`), newest first, or null. */
export function pauseRecordForMember(db: BusDb, carrierRunId: string, wsId: string, pausedAt: number): PauseRecordRow | null {
  const r = db
    .prepare('SELECT * FROM pause_records WHERE run_id = ? AND ws_id = ? AND paused_at = ? ORDER BY id DESC LIMIT 1')
    .get(carrierRunId, wsId, pausedAt) as RawRow | undefined;
  return r ? toRow(r) : null;
}

/** Every Bilan row of one pause (carrier + `paused_at`), oldest first. */
export function listPauseRecords(db: BusDb, carrierRunId: string, pausedAt?: number): PauseRecordRow[] {
  const rows =
    pausedAt === undefined
      ? (db.prepare('SELECT * FROM pause_records WHERE run_id = ? ORDER BY id').all(carrierRunId) as RawRow[])
      : (db
          .prepare('SELECT * FROM pause_records WHERE run_id = ? AND paused_at = ? ORDER BY id')
          .all(carrierRunId, pausedAt) as RawRow[]);
  return rows.map(toRow).filter((r) => r.wsId !== PAUSE_ORIGIN_WS);
}

/** The rows a coordinator of `runId` should read: its own subtree's members under the carrier's pause. */
export function listPauseRecordsForRun(db: BusDb, carrierRunId: string, runId: string, pausedAt: number): PauseRecordRow[] {
  const inScope = new Set(runSubtreeIds(db, runId));
  return listPauseRecords(db, carrierRunId, pausedAt).filter((r) => {
    const mr = r.activity?.memberRun;
    return mr === undefined ? runId === carrierRunId : inScope.has(mr);
  });
}

/**
 * Stamp `runs.pause_trap_at`: the trap finished for THIS pause. Guarded on `paused_at` so a trap
 * that outlived a resume+re-pause cannot stamp the NEW pause as done.
 */
export function markTrapDone(db: BusDb, carrierRunId: string, pausedAt: number, at = Date.now()): boolean {
  const info = db
    .prepare('UPDATE runs SET pause_trap_at = ? WHERE id = ? AND paused_at = ? AND pause_trap_at IS NULL')
    .run(at, carrierRunId, pausedAt);
  return info.changes === 1;
}

/** Append a note to a member's Bilan (creating a minimal row if the trap has none yet). */
export function appendPauseRecordNote(db: BusDb, carrierRunId: string, wsId: string, pausedAt: number, note: string): void {
  const tx = db.transaction(() => {
    const row = pauseRecordForMember(db, carrierRunId, wsId, pausedAt);
    if (!row) {
      insertPauseRecord(db, {
        runId: carrierRunId,
        wsId,
        pausedAt,
        activity: { surface: 'none', notes: [note] },
        snapshotRef: null,
        dirty: null,
        killed: null,
        error: null,
      });
      return;
    }
    const a: PauseRecordActivity = row.activity ?? { surface: 'none' };
    updatePauseRecord(db, row.id, { activity: { ...a, notes: [...(a.notes ?? []), note].slice(-50) } });
  });
  tx.immediate();
}

/**
 * Read-modify-write a member's `activity.containers` in ONE immediate transaction (the trap's final write, the turn observer's notes and the Reprise's
 * restart results all touch the same row: none may overwrite another's). `fn` gets the current value (undefined when none) and returns the new one.
 * A missing row is created minimal — the Reprise must be able to record a result for a member whose Bilan row the trap never wrote.
 */
export function updatePauseRecordContainers(db: BusDb, carrierRunId: string, wsId: string, pausedAt: number, fn: (cur: PauseRecordContainers | undefined) => PauseRecordContainers): void {
  const tx = db.transaction(() => {
    const row = pauseRecordForMember(db, carrierRunId, wsId, pausedAt);
    if (!row) {
      insertPauseRecord(db, { runId: carrierRunId, wsId, pausedAt, activity: { surface: 'none', containers: fn(undefined) }, snapshotRef: null, dirty: null, killed: null, error: null });
      return;
    }
    const a: PauseRecordActivity = row.activity ?? { surface: 'none' };
    updatePauseRecord(db, row.id, { activity: { ...a, containers: fn(a.containers) } });
  });
  tx.immediate();
}

/** #325: persist the Reliquat kill progress (write-ahead of the final whole-activity write) touching ONLY `activity.reliquats`, in one immediate transaction — a concurrent writer's notes / observer kills are never overwritten. */
export function updatePauseRecordLeftovers(db: BusDb, carrierRunId: string, wsId: string, pausedAt: number, fn: (cur: LeftoverReport | undefined) => LeftoverReport): void {
  const tx = db.transaction(() => {
    const row = pauseRecordForMember(db, carrierRunId, wsId, pausedAt);
    if (!row) return; // the trap inserts the provisional row before any process is touched; nothing to attach to otherwise
    const a: PauseRecordActivity = row.activity ?? { surface: 'none' };
    updatePauseRecord(db, row.id, { activity: { ...a, reliquats: fn(a.reliquats) } });
  });
  tx.immediate();
}

/** Every carrier whose pause is ACTIVE (paused_at set AND its frozen `pause` switch ON), whether or not its trap finished.
 *  The re-arm pass reads it: a member's idle keeper must be watched for CLI-started turns for the whole pause. */
export function activePauseCarriers(db: BusDb): RunPauseInfo[] {
  const rows = db
    .prepare(
      `SELECT r.id, r.paused_at, r.paused_by, r.pause_mode, r.pause_trap_at, f.flags AS flags_json
         FROM runs r LEFT JOIN run_flags f ON f.run_id = r.id
        WHERE r.paused_at IS NOT NULL AND r.closed_at IS NULL`, // #437: a closed run (coordinator archived / deleted) is not re-armed
    )
    .all() as Array<Record<string, unknown>>;
  return rows
    .filter((r) => parseSwitches((r.flags_json as string | null | undefined) ?? null).pause === true)
    .map((r) => ({
      runId: String(r.id),
      pausedAt: Number(r.paused_at),
      pausedBy: (r.paused_by as string | null) ?? null,
      mode: (r.pause_mode as string | null) ?? null,
      trapAt: r.pause_trap_at === null || r.pause_trap_at === undefined ? null : Number(r.pause_trap_at),
    }));
}

/** The NEWEST pause that has Bilan rows in scope of `runId` (its own run or any run of its subtree) — readable after the
 *  lift: `pause_records` history outlives `run resume`. Null when none. */
export function latestPauseRecordFor(db: BusDb, runId: string): { carrierRunId: string; pausedAt: number; rows: PauseRecordRow[] } | null {
  const inScope = new Set(runSubtreeIds(db, runId));
  const recent = db.prepare('SELECT * FROM pause_records ORDER BY id DESC LIMIT 500').all() as RawRow[];
  for (const raw of recent) {
    const r = toRow(raw);
    if (r.wsId === PAUSE_ORIGIN_WS) continue;
    const mr = r.activity?.memberRun;
    if (r.runId === runId || (mr !== undefined && inScope.has(mr))) {
      const rows = listPauseRecordsForRun(db, r.runId, runId, r.pausedAt);
      if (rows.length > 0) return { carrierRunId: r.runId, pausedAt: r.pausedAt, rows };
    }
  }
  return null;
}

/** Record what the turn observer killed on a paused member, on its activity (never on `killed_json`: that marks the trap complete). */
export function appendObserverKills(
  db: BusDb,
  carrierRunId: string,
  wsId: string,
  pausedAt: number,
  killed: ReadonlyArray<{ pid: number; cmd: string; signal: string; outcome: string; via?: string; cwd?: string | null; evidence?: string }>,
): void {
  if (killed.length === 0) return;
  const tx = db.transaction(() => {
    const row = pauseRecordForMember(db, carrierRunId, wsId, pausedAt);
    const add = killed.map((k) => ({ pid: k.pid, cmd: k.cmd, signal: k.signal, outcome: k.outcome, via: k.via, cwd: k.cwd, evidence: k.evidence })); // D11: pid, cmdline, cwd, reason matched — all kept
    if (!row) {
      insertPauseRecord(db, { runId: carrierRunId, wsId, pausedAt, activity: { surface: 'none', observerKilled: add }, snapshotRef: null, dirty: null, killed: null, error: null });
      return;
    }
    const a: PauseRecordActivity = row.activity ?? { surface: 'none' };
    updatePauseRecord(db, row.id, { activity: { ...a, observerKilled: [...(a.observerKilled ?? []), ...add].slice(-100) } });
  });
  tx.immediate();
}

/** Record the pausing call's process chain (called by the CLI right after a successful `run pause`). Idempotent per (carrier, paused_at). */
export function recordPauseOrigin(db: BusDb, carrierRunId: string, pausedAt: number, chain: PauseOriginProc[]): void {
  const tx = db.transaction(() => {
    if (pauseRecordForMember(db, carrierRunId, PAUSE_ORIGIN_WS, pausedAt)) return;
    insertPauseRecord(db, { runId: carrierRunId, wsId: PAUSE_ORIGIN_WS, pausedAt, activity: { surface: 'none', origin: { chain } }, snapshotRef: null, dirty: null, killed: null, error: null });
  });
  tx.immediate();
}

/** The HUMAN took this Pause over (a Pause dure over an agent's douce, D-pick Q1/Q2): REPLACE the recorded chain — nobody is the pauser any more, nobody is spared (`recordPauseOrigin` is first-wins, so it cannot). Inserts when none was recorded. */
export function replacePauseOrigin(db: BusDb, carrierRunId: string, pausedAt: number, chain: PauseOriginProc[]): void {
  const tx = db.transaction(() => {
    const row = pauseRecordForMember(db, carrierRunId, PAUSE_ORIGIN_WS, pausedAt);
    if (!row) {
      insertPauseRecord(db, { runId: carrierRunId, wsId: PAUSE_ORIGIN_WS, pausedAt, activity: { surface: 'none', origin: { chain } }, snapshotRef: null, dirty: null, killed: null, error: null });
      return;
    }
    updatePauseRecord(db, row.id, { activity: { ...(row.activity ?? { surface: 'none' }), origin: { chain } } });
  });
  tx.immediate();
}

/** The recorded chain of the call that made THIS pause, or null when none was recorded (an older CLI, or a pause written another way). */
export function readPauseOrigin(db: BusDb, carrierRunId: string, pausedAt: number): PauseOriginProc[] | null {
  return pauseRecordForMember(db, carrierRunId, PAUSE_ORIGIN_WS, pausedAt)?.activity?.origin?.chain ?? null;
}
