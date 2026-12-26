// #1050 (spec #1044) — `orchestra feature import`: the agents' past `orchestra …` commands, rebuilt from transcripts. Emplois only (source agent, no
// outcome, no duration), never on a day real counting covers, each tool call once — however many times it runs or transcripts hold it.
import os from 'node:os';
import { planImport } from '../shared/feature-import.ts';
import { partOf } from '../shared/feature-catalogue.ts';
import { daysBefore } from '../shared/feature-report.ts';
import { FEATURE_RETENTION_DAYS, openFeatureStore, readFeatureRows, recordRebuiltUses } from '../main/feature-store.ts';
import { commandName } from './feature-count.ts';
import { scanTranscripts, transcriptConfigDirs } from './feature-transcripts.ts';

export interface ImportResult {
  imported: number;
  /** Imported by an earlier call. */
  already: number;
  covered: number;
  ignored: number;
  transcripts: number;
  /** Torn or unreadable: nothing of them was imported. */
  skipped: number;
}

/** Throws when the feature store cannot be written: nothing is imported then. */
export function importPastCommands(deps: { home: string; now(): number; env?: NodeJS.ProcessEnv }): ImportResult {
  const env = deps.env ?? process.env;
  const now = deps.now();
  const scan = scanTranscripts(transcriptConfigDirs(env, env.HOME || os.homedir()));
  const db = openFeatureStore(deps.home, { now });
  try {
    const { countedSince } = readFeatureRows(deps.home, now);
    const plan = planImport(scan.runs, {
      partOfRun: (argv) => {
        const name = commandName(argv);
        const ref = name === null ? undefined : partOf('cli', name);
        return ref?.kind === 'act' ? ref : undefined;
      },
      countedSince: (feature) => countedSince[feature],
      keptFrom: daysBefore(now, FEATURE_RETENTION_DAYS),
    });
    const imported = recordRebuiltUses(db, plan.emplois);
    return { imported, already: plan.emplois.length - imported, covered: plan.covered, ignored: plan.ignored, transcripts: scan.files, skipped: scan.skipped };
  } finally {
    db.close();
  }
}

export function renderImport(r: ImportResult): string {
  return (
    `${r.imported} emplois rebuilt from ${r.transcripts} transcripts (source agent; no outcome, no duration).\n` +
    `left out: ${r.already} already imported, ${r.covered} on days already counted, ${r.ignored} not an emploi or older than a year.\n` +
    `${r.skipped} torn or unreadable transcripts skipped.\n`
  );
}
