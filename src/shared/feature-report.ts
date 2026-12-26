// #1045 (spec #1044) — store rows → the report `orchestra feature report` prints. Pure: the store is src/main/feature-store.ts, the text src/cli/feature-cmd.ts.
import type { Feature, FeatureSurface, PartKind } from './feature-catalogue.ts';
import { WAIT_FIGURE_FEATURE, waitFiguresOf, type WaitFigureRow, type WaitFigures } from './wait-figures.ts';

export type UseSource = 'human' | 'agent' | 'host';
export type UseOutcome = 'ok' | 'refused' | 'failed';
export const USE_SOURCES: readonly UseSource[] = ['human', 'agent', 'host'];
export const USE_OUTCOMES: readonly UseOutcome[] = ['ok', 'refused', 'failed'];
export const REPORT_WINDOWS = [7, 30, 90] as const;
export type ReportWindow = (typeof REPORT_WINDOWS)[number];

const DAY_MS = 86_400_000;
/** UTC ISO day — the store's only time grain. */
export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);
export const daysBefore = (now: number, n: number): string => dayOf(now - n * DAY_MS);

/** Quarter-octave histogram: a doubled median moves four buckets. */
export const durationBucket = (ms: number): number => Math.floor(Math.log2(Math.max(1, ms)) * 4);
export const bucketMs = (bucket: number): number => Math.round(2 ** ((bucket + 0.5) / 4));

export interface FeatureStoreRows {
  /** `outcome` is '' on a rebuilt row (none is known). */
  daily: { day: string; feature: string; part: string; source: UseSource; outcome: UseOutcome | ''; rebuilt: boolean; n: number }[];
  abandons: { day: string; feature: string; part: string; source: UseSource; n: number }[];
  durations: { day: string; feature: string; part: string; bucket: number; n: number }[];
  countedSince: Record<string, string>;
  /** #1137: the judge's figures, per day and model. */
  judge?: WaitFigureRow[];
  /** #1048: the mécanismes' firings; `pending` already excludes those nothing can observe any more. */
  firings: FiringRow[];
  gaps: string[];
  /** The store could not be opened at all: the figures are missing, not zero. */
  unreadable?: boolean;
}

export type FiringState = 'effect' | 'no-effect' | 'unknown' | 'pending';
export interface FiringRow {
  day: string;
  feature: string;
  effect: FiringState;
  n: number;
}

/** #1048: `pending` (window open) and `unknown` (cannot be observed) stand apart, out of any rate. */
export interface MechanismFigures {
  firings: number;
  effect: number;
  noEffect: number;
  pending: number;
  unknown: number;
}

export function mechanismFiguresOf(firings: readonly FiringRow[], since: string, today: string): MechanismFigures {
  const out: MechanismFigures = { firings: 0, effect: 0, noEffect: 0, pending: 0, unknown: 0 };
  for (const r of firings) {
    if (r.day < since || r.day > today) continue;
    out.firings += r.n;
    out[r.effect === 'no-effect' ? 'noEffect' : r.effect] += r.n;
  }
  return out;
}

export interface Tally {
  ok: number;
  refused: number;
  failed: number;
  abandoned: number;
  rebuilt: number;
}

export interface Durations {
  count: number;
  medianMs: number | null;
  /** bucket (see `durationBucket`) → emplois */
  histogram: Record<string, number>;
}

export interface WindowFigures extends Tally {
  bySource: Record<UseSource, Tally>;
  durations: Durations;
}

export type Windows = Record<ReportWindow, WindowFigures>;

export interface PartReport {
  part: string;
  surface: FeatureSurface | null;
  kind: PartKind;
  lastUse: string | null;
  windows: Windows;
}

export interface FeatureReportRow {
  id: string;
  name: string;
  group: string;
  mechanism: boolean;
  safetyNet: boolean;
  /** The day real counting of this feature started; rebuilt rows never move it. */
  countedSince: string | null;
  lastUse: string | null;
  windows: Windows;
  parts: PartReport[];
  /** #1048: mécanismes only — firings and effects per window. */
  figures?: Record<ReportWindow, MechanismFigures>;
  /** #1137: « T'attend » only — what the judge did and got wrong per window. */
  judge?: Record<ReportWindow, WaitFigures>;
}

export interface FeatureReport {
  features: FeatureReportRow[];
  /** Days on which something could not be written. */
  gaps: string[];
  unreadable?: boolean;
}

/** A handler that said no (the product's own plain `Error`) vs something that broke (system / child-process / programming error). */
export function thrownIsRefusal(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (e.constructor.name.endsWith('Refusal')) return true;
  return e.constructor === Error && (e as { code?: unknown }).code === undefined && !/\bfail(ed|s|ure)?\b|timed? ?out/i.test(e.message);
}

/** The `failed` flag of a socket reply built from a caught error: absent = the product refused. */
export const brokeFlag = (e: unknown): { failed?: true } => (thrownIsRefusal(e) ? {} : { failed: true });

const tally = (): Tally => ({ ok: 0, refused: 0, failed: 0, abandoned: 0, rebuilt: 0 });

function median(histogram: Record<string, number>, count: number): number | null {
  if (!count) return null;
  let seen = 0;
  for (const bucket of Object.keys(histogram).map(Number).sort((a, b) => a - b)) {
    seen += histogram[String(bucket)];
    if (seen * 2 >= count) return bucketMs(bucket);
  }
  return null;
}

function windowFigures(rows: Pick<FeatureStoreRows, 'daily' | 'abandons' | 'durations'>, since: string, today: string): WindowFigures {
  const inside = (day: string): boolean => day >= since && day <= today;
  const bySource = Object.fromEntries(USE_SOURCES.map((s) => [s, tally()])) as Record<UseSource, Tally>;
  const total = tally();
  const add = (source: UseSource, key: keyof Tally, n: number): void => {
    total[key] += n;
    bySource[source][key] += n;
  };
  for (const r of rows.daily) if (inside(r.day)) add(r.source, r.rebuilt ? 'rebuilt' : r.outcome || 'ok', r.n);
  for (const r of rows.abandons) if (inside(r.day)) add(r.source, 'abandoned', r.n);
  const histogram: Record<string, number> = {};
  let count = 0;
  for (const r of rows.durations) {
    if (!inside(r.day)) continue;
    histogram[r.bucket] = (histogram[r.bucket] ?? 0) + r.n;
    count += r.n;
  }
  return { ...total, bySource, durations: { count, medianMs: median(histogram, count), histogram } };
}

function figures(rows: Pick<FeatureStoreRows, 'daily' | 'abandons' | 'durations'>, now: number): { windows: Windows; lastUse: string | null } {
  const today = dayOf(now);
  const windows = Object.fromEntries(REPORT_WINDOWS.map((w) => [w, windowFigures(rows, daysBefore(now, w - 1), today)])) as Windows;
  const lastUse = rows.daily.reduce<string | null>((last, r) => (last === null || r.day > last ? r.day : last), null);
  return { windows, lastUse };
}

function slice(rows: FeatureStoreRows, keep: (r: { feature: string; part: string }) => boolean): Pick<FeatureStoreRows, 'daily' | 'abandons' | 'durations'> {
  return { daily: rows.daily.filter(keep), abandons: rows.abandons.filter(keep), durations: rows.durations.filter(keep) };
}

const judgeWindows = (rows: readonly WaitFigureRow[], now: number): Record<ReportWindow, WaitFigures> =>
  Object.fromEntries(REPORT_WINDOWS.map((w) => [w, waitFiguresOf(rows, daysBefore(now, w - 1), dayOf(now))])) as Record<ReportWindow, WaitFigures>;

const mechanismWindows = (firings: readonly FiringRow[], now: number): Record<ReportWindow, MechanismFigures> =>
  Object.fromEntries(REPORT_WINDOWS.map((w) => [w, mechanismFiguresOf(firings, daysBefore(now, w - 1), dayOf(now))])) as Record<ReportWindow, MechanismFigures>;

export function buildFeatureReport(rows: FeatureStoreRows, catalogue: readonly Feature[], now: number): FeatureReport {
  const features = catalogue.map((f): FeatureReportRow => {
    const own = slice(rows, (r) => r.feature === f.id);
    const acts = f.parts.filter((p) => p.kind === 'act');
    // A row can name a part the feature does not own (a phone act also counted for Accès mobile): it is listed too.
    const extra = [...new Set([...own.daily, ...own.abandons].map((r) => r.part))].filter((name) => !acts.some((p) => p.name === name));
    const parts = [...acts, ...extra.map((name) => ({ name, surface: null, kind: 'act' as const }))].map((p): PartReport => ({
      part: p.name,
      surface: p.surface,
      kind: p.kind,
      ...figures(slice({ ...rows, ...own }, (r) => r.part === p.name), now),
    }));
    return {
      id: f.id,
      name: f.name,
      group: f.group,
      mechanism: f.mechanism,
      safetyNet: f.safetyNet,
      countedSince: rows.countedSince[f.id] ?? null,
      ...figures(own, now),
      parts,
      ...(f.mechanism ? { figures: mechanismWindows(rows.firings.filter((r) => r.feature === f.id), now) } : {}),
      ...(f.id === WAIT_FIGURE_FEATURE ? { judge: judgeWindows(rows.judge ?? [], now) } : {}),
    };
  });
  return { features, gaps: [...new Set(rows.gaps)].sort(), ...(rows.unreadable ? { unreadable: true } : {}) };
}
