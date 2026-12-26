// #1045 (spec #1044) — the feature store: `<ORCHESTRA_HOME>/feature-usage.sqlite` (its own file, not the bus), daily totals only, kept 1 year.
// Counting never breaks a feature: nothing here throws out of a `record*`, and a write that fails is noted once a day in `feature-gaps.log`.
// Privacy: a row holds a day, a feature id, a catalogue part name and enums — nothing a caller typed (see docs/codebase-map/feature-report.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { loadDatabaseCtor } from './bus-binding.ts';
import { defaultHostLockDeps, ownRecord, probePid } from './host-lock.ts';
import { FEATURE_CATALOGUE, FEATURE_IDS, PART_NAMES, isCounted } from '../shared/feature-catalogue.ts';
import { WAIT_FIGURES, type WaitFigure, type WaitFigureRow } from '../shared/wait-figures.ts';
import { isKnownJudgeModel } from '../shared/wait-judge-model.ts';
import { dayOf, daysBefore, durationBucket, USE_OUTCOMES, USE_SOURCES, type UseOutcome, type UseSource, type FeatureStoreRows } from '../shared/feature-report.ts';

export const FEATURE_STORE_FILE = 'feature-usage.sqlite';
export const FEATURE_GAPS_FILE = 'feature-gaps.log';
export const FEATURE_RETENTION_DAYS = 365;
const BUSY_TIMEOUT_MS = 500;

export type FeatureDb = Database;

/** One entry per schema version, applied in order; a later ticket appends. */
const MIGRATIONS: readonly string[] = [
  `CREATE TABLE daily (day TEXT NOT NULL, feature TEXT NOT NULL, part TEXT NOT NULL, source TEXT NOT NULL, outcome TEXT NOT NULL, rebuilt INTEGER NOT NULL, n INTEGER NOT NULL,
     PRIMARY KEY (day, feature, part, source, outcome, rebuilt));
   CREATE TABLE abandons (day TEXT NOT NULL, feature TEXT NOT NULL, part TEXT NOT NULL, source TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, feature, part, source));
   CREATE TABLE durations (day TEXT NOT NULL, feature TEXT NOT NULL, part TEXT NOT NULL, bucket INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, feature, part, bucket));
   CREATE TABLE counted_since (feature TEXT PRIMARY KEY, day TEXT NOT NULL);`,
  // #1050: the tool calls `feature import` already rebuilt (opaque transcript ids) — daily totals cannot tell.
  `CREATE TABLE imported_runs (key TEXT PRIMARY KEY)`,
  // #1048: one row per mécanisme firing; `effect` NULL while undecided, `host` = `<pid>.<start ticks>` of the process that can still decide it.
  `CREATE TABLE firings (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, feature TEXT NOT NULL, source TEXT NOT NULL, effect TEXT, host TEXT NOT NULL);
   CREATE INDEX firings_day ON firings (day);`,
  // #1137: the judge's figures — day, figure, model; no text, no line, no workspace.
  `CREATE TABLE judge_figures (day TEXT NOT NULL, figure TEXT NOT NULL, model TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, figure, model))`,
];

function construct(home: string, opts: Record<string, unknown> = {}): FeatureDb {
  const Ctor = loadDatabaseCtor() as unknown as new (file: string, o: Record<string, unknown>) => FeatureDb;
  const db = new Ctor(path.join(home, FEATURE_STORE_FILE), opts);
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return db;
}

function upgradeSchema(db: FeatureDb): void {
  const version = (): number => Number(db.pragma('user_version', { simple: true }));
  if (version() >= MIGRATIONS.length) return;
  db.transaction(() => {
    for (let v = version(); v < MIGRATIONS.length; v++) db.exec(`${MIGRATIONS[v]}; PRAGMA user_version = ${v + 1}`);
  }).immediate();
}

/** Real counting of a feature starts the first day a store sees a counted surface for it, or a real emploi; rebuilt rows never move it. */
function seedCountedSince(db: FeatureDb, today: string): void {
  const counted = FEATURE_CATALOGUE.filter(isCounted);
  const known = new Set((db.prepare('SELECT feature FROM counted_since').all() as { feature: string }[]).map((r) => r.feature));
  const missing = counted.filter((f) => !known.has(f.id));
  if (!missing.length) return;
  db.transaction(() => missing.forEach((f) => insertCountedSince(db, f.id, today))).immediate();
}

const insertCountedSince = (db: FeatureDb, feature: string, day: string): void => {
  db.prepare('INSERT OR IGNORE INTO counted_since (feature, day) VALUES (?, ?)').run(feature, day);
};

function prune(db: FeatureDb, now: number): void {
  const cutoff = daysBefore(now, FEATURE_RETENTION_DAYS);
  for (const table of ['daily', 'abandons', 'durations', 'firings', 'judge_figures']) {
    if (db.prepare(`SELECT 1 FROM ${table} WHERE day < ? LIMIT 1`).get(cutoff)) db.prepare(`DELETE FROM ${table} WHERE day < ?`).run(cutoff);
  }
}

/** Throws when the store cannot be opened or written — `record*` and `readFeatureRows` are the callers that must not. */
export function openFeatureStore(home: string, opts: { now?: number } = {}): FeatureDb {
  const now = opts.now ?? Date.now();
  fs.mkdirSync(home, { recursive: true });
  const db = construct(home);
  try {
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
    } catch {
      /* a concurrent first opener holds the file: the rollback journal does as well */
    }
    upgradeSchema(db);
    seedCountedSince(db, dayOf(now));
    prune(db, now);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

function gapDays(home: string): string[] {
  try {
    return fs.readFileSync(path.join(home, FEATURE_GAPS_FILE), 'utf8').split('\n').filter((l) => /^\d{4}-\d{2}-\d{2}$/.test(l));
  } catch {
    return [];
  }
}

/** `<pid>.<start ticks>`: a recycled pid is another host. */
export function hostToken(home: string): string {
  const rec = ownRecord(defaultHostLockDeps(home));
  return `${rec.pid}.${rec.startTicks}`;
}

export function hostAlive(home: string, token: string): boolean {
  const [pid, ticks] = token.split('.').map(Number);
  const probe = probePid(defaultHostLockDeps(home))(pid);
  return probe.alive && (probe.startTicks === null || probe.startTicks === ticks);
}

/** A day, never the error: its text can hold a path. */
function recordGap(home: string, now: number): void {
  try {
    const today = dayOf(now);
    const days = gapDays(home);
    if (days.includes(today)) return;
    const cutoff = daysBefore(now, FEATURE_RETENTION_DAYS);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, FEATURE_GAPS_FILE), `${[...days.filter((d) => d >= cutoff), today].join('\n')}\n`, { mode: 0o600 });
  } catch {
    /* the home itself cannot be written: `readFeatureRows` reports that day when it cannot open the store */
  }
}

/** A `node --test` run (its children inherit NODE_TEST_CONTEXT) that set no scratch home: its commands are not the owner's emplois. */
const testRunOnTheRealHome = (home: string): boolean => Boolean(process.env.NODE_TEST_CONTEXT) && !process.env.ORCHESTRA_HOME && path.resolve(home) === path.join(os.homedir(), '.orchestra');

/** One write transaction; never throws — a failed write is noted as a gap, and answers false. */
export function writeFeatureStore(home: string, now: number, run: (db: FeatureDb) => void): boolean {
  if (testRunOnTheRealHome(home)) return false;
  try {
    const db = openFeatureStore(home, { now });
    try {
      db.transaction(() => run(db)).immediate();
    } finally {
      db.close();
    }
    return true;
  } catch {
    recordGap(home, now);
    return false;
  }
}

const declared = (x: { feature: string; part: string; source: UseSource }): boolean =>
  FEATURE_IDS.has(x.feature) && PART_NAMES.has(x.part) && USE_SOURCES.includes(x.source);

export function recordUse(
  home: string,
  x: { feature: string; part: string; source: UseSource; outcome?: UseOutcome; durationMs?: number; at?: number; rebuilt?: boolean },
): void {
  const now = Date.now();
  const at = x.at ?? now;
  if (!declared(x) || !Number.isFinite(new Date(at).getTime()) || (x.outcome !== undefined && !USE_OUTCOMES.includes(x.outcome))) return;
  const day = dayOf(at);
  if (day < daysBefore(now, FEATURE_RETENTION_DAYS)) return;
  const rebuilt = x.rebuilt === true;
  writeFeatureStore(home, now, (db) => {
    addDaily(db, day, x, rebuilt);
    if (!rebuilt) insertCountedSince(db, x.feature, day);
    if (!rebuilt && x.durationMs !== undefined && Number.isFinite(x.durationMs)) {
      db.prepare('INSERT INTO durations (day, feature, part, bucket, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1').run(day, x.feature, x.part, durationBucket(x.durationMs));
    }
  });
}

/** A rebuilt row has no outcome. */
const addDaily = (db: FeatureDb, day: string, x: { feature: string; part: string; source: UseSource; outcome?: UseOutcome }, rebuilt: boolean): void => {
  db.prepare('INSERT INTO daily (day, feature, part, source, outcome, rebuilt, n) VALUES (?, ?, ?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1').run(
    day, x.feature, x.part, x.source, rebuilt ? '' : (x.outcome ?? 'ok'), rebuilt ? 1 : 0,
  );
};

/** #1050: rebuilt agent emplois, each tool call once. One transaction for the call's id AND its row: all or nothing, and it THROWS. Returns how many were new. */
export function recordRebuiltUses(db: FeatureDb, rows: readonly { key: string; feature: string; part: string; at: number }[]): number {
  const claim = db.prepare('INSERT OR IGNORE INTO imported_runs (key) VALUES (?)');
  return db.transaction(() => {
    let added = 0;
    for (const r of rows) {
      const x = { feature: r.feature, part: r.part, source: 'agent' as const };
      if (!declared(x) || !claim.run(r.key).changes) continue;
      addDaily(db, dayOf(r.at), x, true);
      added++;
    }
    return added;
  }).immediate();
}

export function recordAbandon(home: string, x: { feature: string; part: string; source: UseSource; at?: number }): void {
  const now = Date.now();
  const at = x.at ?? now;
  if (!declared(x) || !Number.isFinite(new Date(at).getTime())) return;
  const day = dayOf(at);
  if (day < daysBefore(now, FEATURE_RETENTION_DAYS)) return;
  writeFeatureStore(home, now, (db) => {
    db.prepare('INSERT INTO abandons (day, feature, part, source, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1').run(day, x.feature, x.part, x.source);
  });
}

/** #1137: one count of the judge. Only a declared figure and a model of the list are ever written; never throws. */
export function recordWaitFigure(home: string, x: { figure: WaitFigure; model: string; at?: number }): void {
  const now = Date.now();
  const at = x.at ?? now;
  if (!WAIT_FIGURES.includes(x.figure) || !isKnownJudgeModel(x.model) || !Number.isFinite(new Date(at).getTime())) return;
  writeFeatureStore(home, now, (db) => {
    db.prepare('INSERT INTO judge_figures (day, figure, model, n) VALUES (?, ?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1').run(dayOf(at), x.figure, x.model);
  });
}

function judgeRowsOf(db: FeatureDb, cutoff: string): WaitFigureRow[] {
  try {
    return db.prepare('SELECT day, figure, model, n FROM judge_figures WHERE day >= ?').all(cutoff) as WaitFigureRow[];
  } catch {
    return []; // a store opened read-only before the table existed
  }
}

/** A firing still undecided whose host is gone can no longer be observed: unknown. */
function firingsOf(db: FeatureDb, home: string, cutoff: string): FeatureStoreRows['firings'] {
  try {
    const rows = db.prepare('SELECT day, feature, effect, host, COUNT(*) AS n FROM firings WHERE day >= ? GROUP BY day, feature, effect, host').all(cutoff) as Array<{ day: string; feature: string; effect: 'effect' | 'no-effect' | 'unknown' | null; host: string; n: number }>;
    return rows.map((r) => ({ day: r.day, feature: r.feature, effect: r.effect ?? (hostAlive(home, r.host) ? 'pending' : 'unknown'), n: r.n }));
  } catch {
    return []; // a store opened read-only before the table existed
  }
}

function rowsOf(db: FeatureDb, home: string, now: number): Omit<FeatureStoreRows, 'gaps'> {
  const cutoff = daysBefore(now, FEATURE_RETENTION_DAYS);
  const all = <T>(sql: string): T[] => db.prepare(sql).all(cutoff) as T[];
  return {
    daily: all<FeatureStoreRows['daily'][number]>('SELECT * FROM daily WHERE day >= ?').map((r) => ({ ...r, rebuilt: Boolean(r.rebuilt) })),
    abandons: all<FeatureStoreRows['abandons'][number]>('SELECT * FROM abandons WHERE day >= ?'),
    durations: all<FeatureStoreRows['durations'][number]>('SELECT * FROM durations WHERE day >= ?'),
    firings: firingsOf(db, home, cutoff),
    judge: judgeRowsOf(db, cutoff),
    countedSince: Object.fromEntries((db.prepare('SELECT feature, day FROM counted_since').all() as { feature: string; day: string }[]).map((r) => [r.feature, r.day])),
  };
}

/** For the report. Never throws: a store that cannot be written is read as it is, and counts today as a gap. */
export function readFeatureRows(home: string, now: number): FeatureStoreRows {
  const gaps = gapDays(home);
  let writable = true;
  for (const open of [() => openFeatureStore(home, { now }), () => construct(home, { readonly: true, fileMustExist: true })]) {
    try {
      const db = open();
      try {
        return { ...rowsOf(db, home, now), gaps: writable ? gaps : [...gaps, dayOf(now)] };
      } finally {
        db.close();
      }
    } catch {
      writable = false;
    }
  }
  return { daily: [], abandons: [], durations: [], firings: [], countedSince: {}, gaps: [...gaps, dayOf(now)], unreadable: true };
}
