// Vague endormie (#428) — production wiring of the sweep (asleep-wave.ts): the roster from the store + bus, the kernel-scope census, and delivery through the SAME function a member's Relance uses
// (`deliverNudge`: Admission, then `sdkStartAndDeliver` — a coordinator in Veille is lazy-started and its conversation resumed). Not importable under plain node --test (store / platform seam):
// asleep-wave-wiring.test.ts pins it by source; the real path is the session-budget rig `scripts/session-budget/vague-endormie.mjs`.

import path from 'node:path';
import { ipcMain } from 'electron';
import { getBus } from './bus.ts';
import { orchestraHome } from './platform/index.ts';
import { readReleasedReaders } from './bus-liveness.ts';
import { readWaitingReaders } from './bus-wake.ts';
import { heldRunIds } from './bus-runs.ts';
import { idleClockOf, seenThisRun } from './idle-clock.ts';
import { sdkHasBackgroundTasks } from './sdk-delivery';
import { wakeRosterEntry } from './wake-roster';
import { log } from './logger.ts';
import { pauseRefusal } from './pause-gate';
import { store } from './store';
import { resolveWaveRunId } from './workspaces';
import { censusLeftoversOf } from './nudge-census.ts';
import { deliverNudge } from './nudge-host.ts';
import { nudgeEnabled } from './nudge-roster.ts';
import { createWaveFileStore } from './asleep-wave-store.ts';
import { asleepMarks, nudgeWaveNow, startAsleepWave, stopAsleepWave, sweepWavesNow, type NudgeNowResult, type WaveDeps } from './asleep-wave.ts';
import { platform } from './platform';
import { getWaveDelays, setWaveDelaysChangedHook } from './wave-delays-setting.ts';
import { delaysToMs, notificationOf, type WaveMarks } from '../shared/wave-human.ts';
import { noAgentRunner } from './noagent.ts';
import { waveFacts, waveFactsOf, type WaveRosterDeps } from './wave-roster.ts';

const busOrThrow = () => {
  const db = getBus();
  if (!db) throw new Error('no bus');
  return db;
};

/** Admission's « this start is held » predicate, injected by index.ts (the one importer of Admission besides the start gates — admission-wiring.test.ts enumerates them). */
let heldStartOf: (wsId: string) => boolean = () => false;

const roster: WaveRosterDeps = {
  workspaces: () => store.workspaces,
  getWorkspace: (id) => store.getWorkspace(id),
  runIdOf: (ws) => resolveWaveRunId(ws),
  released: (readers) => readReleasedReaders(busOrThrow(), readers),
  busWaiting: (readers) => readWaitingReaders(busOrThrow(), readers),
  paused: (ws) => pauseRefusal(ws, 'auto') !== null,
  heldStart: (ws) => heldStartOf(ws.id),
  heldRuns: () => heldRunIds(busOrThrow()),
  lastActivityAt: (ws) => idleClockOf(ws),
  seenThisRun: (ws) => seenThisRun(ws.id),
  backgroundTask: (ws) => sdkHasBackgroundTasks(ws.id),
  wakeable: (ws) => wakeRosterEntry(ws).wakeable,
  commandAlive: (ws) => noAgentRunner().running(ws.id), // #612
};

export const productionWaveDeps: WaveDeps = {
  now: () => Date.now(),
  vagues: () => waveFacts(roster),
  vague: (runId) => waveFactsOf(roster, runId),
  census: (wsId) => censusLeftoversOf(wsId),
  // an absent / corrupt store.json falls back to EMPTY defaults: the roster is then NOT the fleet — same gate as every other destructive pass of the app (index.ts `store.loadedFromDisk`)
  rosterTrusted: () => store.loadedFromDisk,
  // #429: the two delays are live settings, read at every pass (Settings > Vague endormie): a change applies without a restart
  bounds: () => delaysToMs(getWaveDelays()),
  notifyHuman: (n) => {
    const { title, body } = notificationOf(n.coordinator, n.since, n.pending);
    platform.notify({ wsId: n.coordinatorId, kind: 'needsInput', title, body }); // a click focuses the coordinator's row
  },
  onMarks: () => broadcastWaveMarks(),
  persist: createWaveFileStore(() => path.join(orchestraHome(), 'vague-endormie.json')),
  deliver: (coordinatorId, text, retry) => deliverNudge(coordinatorId, text, 'relance-vague', retry ?? (() => sweepWavesNow(productionWaveDeps))),
};

/** The push the renderer subscribes to (the WHOLE set, a snapshot — it cannot drift) and the two channels it calls. */
export const WAVE_MARKS_PUSH_CHANNEL = 'vague:update';
export const WAVE_MARKS_PULL_CHANNEL = 'vague:marks';
export const WAVE_NUDGE_CHANNEL = 'vague:relance';

/** Strictly increasing per process: the renderer keeps the later of a pull and a push. */
let marksRev = 0;
const stamped = (): WaveMarks => ({ rev: ++marksRev, marks: asleepMarks() });

function broadcastWaveMarks(): void {
  platform.broadcast(WAVE_MARKS_PUSH_CHANNEL, stamped());
}

/** Register the pull + the Relancer. Called ONCE at module scope from index.ts (a second registration THROWS on darwin). */
export function registerWaveMarksIpc(): void {
  ipcMain.handle(WAVE_MARKS_PULL_CHANNEL, (): WaveMarks => stamped());
  // The Relancer button: nudge the coordinator again. Main re-judges on fresh facts and refuses a coordinator without a parent — nothing is ever sent to the LEAD's conversation.
  ipcMain.handle(WAVE_NUDGE_CHANNEL, async (_e, runId: unknown): Promise<NudgeNowResult> => (typeof runId === 'string' ? nudgeWaveNow(productionWaveDeps, runId) : 'not-asleep'));
}

/** `ORCHESTRA_RELANCE=0` (the Relance family's kill switch) = never started. */
export function startAsleepWaveHost(opts: { heldStart: (wsId: string) => boolean }): void {
  if (!nudgeEnabled(process.env)) {
    log.info('vague-endormie: disabled by ORCHESTRA_RELANCE=0');
    return;
  }
  heldStartOf = opts.heldStart;
  setWaveDelaysChangedHook(() => void sweepWavesNow(productionWaveDeps)); // a delay edited in Settings is judged at once, not at the next 30 s pass
  startAsleepWave(productionWaveDeps);
}

export { stopAsleepWave };
