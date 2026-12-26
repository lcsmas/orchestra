// #1045 (spec #1044) — `orchestra feature report [--feature <name>] [--json]`. Reads the store file itself, so it answers with the host down.
import { FEATURE_CATALOGUE } from '../shared/feature-catalogue.ts';
import { USE_SOURCES, REPORT_WINDOWS, type PartReport, type Windows } from '../shared/feature-report.ts';
import { buildJudgedReport, VERDICTS, type JudgedReport, type JudgedRow, type Verdict } from '../shared/feature-verdicts.ts';
import { readFeatureRows } from '../main/feature-store.ts';
import { importPastCommands, renderImport } from './feature-import.ts';

export const FEATURE_USAGE = `usage: orchestra feature report [--feature <name>] [--verdict <name>] [--json]
       orchestra feature import [--json]

Each feature's emplois (one deliberate use: a gesture or a command) over the last
7, 30 and 90 days as ok / refused / failed, by source (human, agent, host), with
its last use, the day counting of it started, and the days with a gap (something
could not be written). Counted on this machine only; no argument or text is kept.
  --feature <name>  one feature (its id or name) and its parts
  --verdict <name>  only the features with that verdict
  --json            the report object
Verdicts, first match wins, each printed with its rule; nothing is removed for you:
  safety-net        a filet de sécurité: never judged
  improve           over 20 % of 10+ emplois refused or failed (mécanisme: of 10+
                    firings without effect), or a 30-day median above 1 s and doubled
  too-early         counted for less than 90 days, or a gap in them
  remove-candidate  no emploi (no firing) in 90 days
  ok                none of these

import rebuilds the agents' past \`orchestra …\` commands from the transcripts of
every account, shown apart as "rebuilt" (no outcome, no duration). Only days
before real counting started; running it again adds nothing.`;

export interface FeatureCmdDeps {
  home: string;
  now(): number;
  /** Where `import` finds the accounts and their transcripts; the process env by default. */
  env?: NodeJS.ProcessEnv;
}

export interface FeatureCmdResult {
  exit: number;
  stdout: string;
  stderr: string;
}

const refusal = (text: string): FeatureCmdResult => ({ exit: 2, stdout: '', stderr: `${text}\n` });

function windowLines(windows: Windows, indent: string): string[] {
  return REPORT_WINDOWS.map((w) => {
    const f = windows[w];
    const bySource = USE_SOURCES.map((s) => `${s} ${f.bySource[s].ok}/${f.bySource[s].refused}/${f.bySource[s].failed}`).join(' · ');
    const extra = [
      f.abandoned ? `${f.abandoned} abandoned` : '',
      f.rebuilt ? `${f.rebuilt} rebuilt` : '',
      f.durations.medianMs !== null ? `median ${f.durations.medianMs} ms` : '',
    ].filter(Boolean);
    return `${indent}${`${w}d`.padStart(3)}: ${f.ok} ok, ${f.refused} refused, ${f.failed} failed (${bySource})${extra.length ? ` — ${extra.join(', ')}` : ''}`;
  });
}

const used = (x: { windows: Windows; lastUse: string | null }): boolean => x.lastUse !== null || x.windows[90].abandoned > 0;
const since = (row: JudgedRow): string => (row.countedSince ? `counted since ${row.countedSince}` : 'not counted yet');

const verdictLine = (row: JudgedRow): string => `  verdict: ${row.verdict} — ${row.rule}`;

/** #1048: a mécanisme shows firings, effects, pending and unknown apart; a filet de sécurité its firings only. */
function mechanismLines(row: JudgedRow): string[] {
  return REPORT_WINDOWS.map((w) => {
    const f = row.figures![w];
    const head = `  ${`${w}d`.padStart(3)}: ${f.firings} firing(s)`;
    return row.safetyNet ? head : `${head} — effect ${f.effect}, no effect ${f.noEffect}, pending ${f.pending}, unknown ${f.unknown}`;
  });
}

/** #1137: the judge's own count, so the model is changed on figures. */
function judgeLines(row: JudgedRow): string[] {
  if (!row.judge) return [];
  return ['  judge:', ...REPORT_WINDOWS.flatMap((w) => {
    const f = row.judge![w];
    const models = Object.entries(f.models).sort(([a], [b]) => a.localeCompare(b))
      .map(([m, x]) => `         ${m}: ${x.judged} judged, ${x.opened} opened, ${x.unsure} unsure, ${x.missed} missed, ${x.nothingToDo} « rien à faire », ${x.failed} failed`);
    return [`    ${`${w}d`.padStart(3)}: ${f.judged} turn(s) judged, ${f.opened} wait(s) opened, ${f.unsure} unsure, ${f.missed} missed, ${f.nothingToDo} « rien à faire », ${f.failed} failed call(s), ${f.missedNotModel} missed not on the model (turn not judged, or it had listed it)`, ...models];
  })];
}

const featureLines = (row: JudgedRow): string[] => [...baseFeatureLines(row), ...judgeLines(row)];

function baseFeatureLines(row: JudgedRow): string[] {
  if (row.figures && (row.figures[90].firings > 0 || (row.countedSince && !used(row)))) return [`${row.name} [${row.id}] — ${since(row)}`, ...mechanismLines(row), verdictLine(row)];
  if (!used(row)) return [`${row.name} [${row.id}] — 0 ok, 0 refused, 0 failed (7/30/90d), never used, ${since(row)}`, verdictLine(row)];
  return [`${row.name} [${row.id}] — ${since(row)}, last use ${row.lastUse ?? 'never'}`, ...windowLines(row.windows, '  '), verdictLine(row)];
}

function partLines(part: PartReport): string[] {
  if (!used(part)) return [`    ${part.part} — never used`];
  return [`    ${part.part} — last use ${part.lastUse ?? 'never'}`, ...windowLines(part.windows, '      ')];
}

function render(report: JudgedReport, withParts: boolean): string {
  const lines: string[] = ['ok/refused/failed by source. An emploi is one deliberate use.'];
  if (report.unreadable) lines.push('THE FEATURE STORE CANNOT BE READ: the figures below are missing, not zero.');
  lines.push(`gaps (something was not written): ${report.gaps.length ? report.gaps.join(', ') : 'none'}`);
  let group = '';
  for (const row of report.features) {
    if (row.group !== group) {
      group = row.group;
      lines.push('', group);
    }
    lines.push(...featureLines(row));
    if (withParts) lines.push('  parts:', ...(row.parts.length ? row.parts.flatMap(partLines) : ['    none counted']));
  }
  return `${lines.join('\n')}\n`;
}

function runImport(rest: readonly string[], deps: FeatureCmdDeps): FeatureCmdResult {
  const unknown = rest.find((a) => a !== '--json');
  if (unknown !== undefined) return refusal(`orchestra feature import: unknown argument "${unknown}"\n${FEATURE_USAGE}`);
  try {
    const result = importPastCommands(deps);
    return { exit: 0, stdout: rest.includes('--json') ? `${JSON.stringify(result)}\n` : renderImport(result), stderr: '' };
  } catch (e) {
    return { exit: 1, stdout: '', stderr: `orchestra feature import: the feature store cannot be written, nothing was imported (${(e as Error).message})\n` };
  }
}

/** `argv` = what follows `orchestra feature`. */
export function runFeatureCommand(argv: readonly string[], deps: FeatureCmdDeps): FeatureCmdResult {
  const [verb, ...rest] = argv;
  if (verb === 'import') return runImport(rest, deps);
  if (verb !== 'report') return refusal(FEATURE_USAGE);
  let json = false;
  let wanted: string | undefined;
  let verdict: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--json') json = true;
    else if (a === '--feature' || a.startsWith('--feature=')) {
      wanted = a === '--feature' ? rest[++i] : a.slice('--feature='.length);
      if (!wanted) return refusal('orchestra feature report: --feature needs a name');
    } else if (a === '--verdict' || a.startsWith('--verdict=')) {
      verdict = a === '--verdict' ? rest[++i] : a.slice('--verdict='.length);
      if (!VERDICTS.includes(verdict as Verdict)) return refusal(`orchestra feature report: --verdict needs one of: ${VERDICTS.join(', ')}`);
    } else return refusal(`orchestra feature report: unknown argument "${a}"\n${FEATURE_USAGE}`);
  }
  let catalogue = FEATURE_CATALOGUE;
  if (wanted !== undefined) {
    const w = wanted.toLowerCase();
    catalogue = FEATURE_CATALOGUE.filter((f) => f.id === w || f.name.toLowerCase() === w);
    if (!catalogue.length) return refusal(`orchestra feature report: no feature "${wanted}" — one of: ${FEATURE_CATALOGUE.map((f) => f.id).join(', ')}`);
  }
  const now = deps.now();
  const judged = buildJudgedReport(readFeatureRows(deps.home, now), catalogue, now);
  const report = verdict === undefined ? judged : { ...judged, features: judged.features.filter((f) => f.verdict === verdict) };
  return { exit: 0, stdout: json ? `${JSON.stringify(report)}\n` : render(report, wanted !== undefined), stderr: '' };
}
