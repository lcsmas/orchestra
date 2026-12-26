// #351 — worker-release-auto-host.ts imports the store / platform seam (not loadable under node --test): the facts that make the sweep real in the app are pinned by source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
const HOST = src('./worker-release-auto-host.ts');

test('#351 the host sweep gives the Congé through #350’s giveWorkerRelease, reads the real pause gate, turn clocks and the delay setting, and never sweeps an unloaded store', () => {
  assert.match(HOST, /import \{ giveWorkerRelease, setHostWorkerReleaseLapsed \} from '\.\/worker-release\.ts';/);
  assert.match(HOST, /giveWorkerRelease: \(id, by\) => giveWorkerRelease\(id, by\),/);
  assert.match(HOST, /startWorkerReleaseAuto\(\): void \{[^}]*setHostWorkerReleaseLapsed\(\(ws\) => \{[^}]*hostWorkerReleaseLapsed\(deps, db, ws\);/);
  assert.match(HOST, /paused: \(ws\) => pauseRefusal\(ws, 'auto'\) !== null,/);
  assert.match(HOST, /turnStartAt: \(ws\) => mergedTurnStart\(ws\.lastTurnStartAt, sdkTurnClock\(ws\.id\)\),/);
  assert.match(HOST, /delayHours: \(\) => getWorkerReleaseDelayHours\(\),/);
  assert.match(HOST, /!store\.loadedFromDisk\) return;/);
});

test('#351 the sweep is started and stopped with the host services, and bus status carries the count', () => {
  const services = src('./host-services.ts');
  assert.match(services, /\n\s+startWorkerReleaseAuto\(\);/);
  assert.ok(services.indexOf('startWorkerReleaseAuto();') < services.indexOf('startWorkerReleaseSweeper();'), 'the first Congé pass must know a lapsed host Congé');
  assert.match(services, /\n\s+stopWorkerReleaseAuto\(\);/);
  assert.match(src('./hooks-server.ts'), /const conge = workerReleaseAwaitingView\(cliRunId\);\s+if \(conge\) runFlagsExtra = \{ \.\.\.runFlagsExtra, conge \};/);
});

test('#351 the delay is persisted in the store, validated on write, and read through the CLI’s key table', () => {
  assert.match(src('./worker-release-delay-setting.ts'), /const error = workerReleaseDelayError\(next\);\s+if \(error\) return \{ ok: false, error \};\s+await store\.setCongeDelayHours/);
  assert.match(src('./store.ts'), /this\.data\.congeDelayHours = next;\s+await this\.save\(\);/);
  assert.match(src('./api-handlers.ts'), /setCongeDelayHours: async \(hours\) => setCongeDelayHours\(hours\),/);
});
