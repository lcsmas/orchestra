// #515 — the production wiring of `/fanoutAcceptance` is pinned by source (it imports the store / Electron seam): the route is registered, the spawn goes through the AGENT spawn route
// (name → role table → Opus 5.5), the freeze status is a bus `status` filed in the RECIPIENT's own run. The behaviour is driven in src/cli/fanout-acceptance-forced.test.ts + the rig.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string): string => fs.readFileSync(path.join(import.meta.dirname, rel), 'utf8');

test('hooks-server routes /fanoutAcceptance to the production dispatcher', () => {
  const src = read('hooks-server.ts');
  assert.match(src, /import \{ dispatchFanoutAcceptanceRequest \} from '\.\/fanout-acceptance-wiring\.ts'/);
  assert.match(src, /route === '\/fanoutAcceptance'[\s\S]{0,400}await dispatchFanoutAcceptanceRequest\(msg\)/);
});

test('wiring: the writer is spawned through dispatchAgentSpawnRequest (the role table pins the model), the status is a bus `status` in the recipient\'s run', () => {
  const src = read('fanout-acceptance-wiring.ts');
  assert.match(src, /dispatchAgentSpawnRequest\(\{[^}]*name: i\.name/);
  assert.doesNotMatch(src, /model:/, 'no model pin of its own: the `accept-` prefix does it (fleet-roles.ts)');
  assert.match(src, /kind: 'status'/);
  assert.match(src, /runId: resolveWaveRunId\(ws\)/);
  assert.match(src, /recipient: to/);
});

test('#614 wiring: the host reports a workspace\'s transcript directory through the SDK\'s own resolution (pinned account + mangled worktree)', () => {
  assert.match(read('fanout-acceptance-wiring.ts'), /transcriptDirOf: \(id\) => \{ const w = store\.getWorkspace\(id\); return w \? transcriptDirOfWorkspace\(w\) : null; \}/);
  assert.match(read('agent-sdk.ts'), /export const transcriptDirOfWorkspace = transcriptDir;/);
});

test('#629 / #628 wiring: the host archives through the app\'s own archiveWorkspace (plan-release: the accepted plan\'s agent; release: a replaced implementer)', () => {
  assert.match(read('fanout-acceptance-wiring.ts'), /import \{ archiveWorkspace, dispatchAgentSpawnRequest,/);
  assert.match(read('fanout-acceptance-wiring.ts'), /archive: \(id\) => archiveWorkspace\(id\)/);
});

test('#682 wiring: the plan agent\'s target repos are checked out by `gh repo clone` under <home>/fanout/<run>/plan-src, shallow, at the run target — before the spawn', () => {
  const src = read('fanout-acceptance-wiring.ts');
  assert.match(src, /checkouts: async \(\{ run, repos, target \}\)/);
  assert.match(src, /'fanout', run, 'plan-src'/);
  assert.match(src, /'gh', \['repo', 'clone', repo, dir, '--', '--depth', '1'/);
  assert.match(src, /`origin\/\$\{target\}`/);
});

test('#747 wiring: the loop\'s order is a TURN of the member (the Réveil\'s own delivery behind Admission), the host reads the SDK session\'s own turn clock beside the spool\'s, and a member with a live JOB is reported working — a container is NOT work (#756 rule 2)', () => {
  const src = read('fanout-acceptance-wiring.ts');
  assert.match(src, /async function deliverOrderNow\(id: string, text: string\)[\s\S]{0,400}wakeHeldForMemory\(ws, \(\) => deliverOrderNow\(id, text\), \{ site: 'fanout-order' \}\)[\s\S]{0,200}sdkStartAndDeliver\(id, text\)/);
  assert.match(src, /deliverOrder: deliverOrderNow,/);
  assert.match(src, /turnStartMs: \(id\) => mergedTurnStart\(store\.getWorkspace\(id\)\?\.lastTurnStartAt, sdkTurnClock\(id\)\)/);
  assert.match(src, /idleSince: idleSinceOf\(idleClockOf\(w\), clock\)/);
  assert.match(src, /workingBy: workingByNow,/);
  assert.match(src, /async function workingByNow[\s\S]{0,1200}sdkHasBackgroundTasks\(id\)[\s\S]{0,500}planToolTrees\(realKillDeps\(\)\.readTable\(\), cli\)\.members\.length > 0/);
});

test('#756 rule 2 + 3 wiring: `workingByNow` never answers `container` (the monitor count stays `containersOf`, for the loop to free), and `idleMs` reads a `running` row over an ended turn through `endedRunning` and says so in `idleVia`', () => {
  const src = read('fanout-acceptance-wiring.ts');
  const fn = /async function workingByNow[\s\S]*?\n}\n/.exec(src)?.[0] ?? '';
  assert.ok(fn.length > 100 && !/getContainerAccounting|'container'/.test(fn), 'workingByNow must not read containers');
  assert.match(src, /containersOf: \(id\) => getContainerAccounting\(\)\.countByWorkspace\.get\(id\) \?\? 0/);
  assert.match(src, /const endedRunningMs = endedRunning\(\{ status: w\.status, gateHeld: probe\?\.gateHeld, turnStartedAt: clock\?\.startedAt \?\? null, turnEndedAt: clock\?\.endedAt \?\? null, lastStreamMessageAt: probe\?\.lastStreamMessageAt, now \}\)/);
  assert.match(src, /idleReading\(\{[^\n]*now, endedRunningMs \}\)/);
  assert.match(src, /if \(ms !== null && w\.status === 'running'\) idleVias\.set\(id, 'ended-running'\); else idleVias\.delete\(id\);/);
  assert.match(src, /idleVia: \(id\) => idleVias\.get\(id\) \?\? null,/);
});

test('#756 rule 1 wiring: the Reprise resume turn starts the member behind the SAME Admission gate (no re-entry), journals its outcome, and the lifted-Pause sink is registered with the trap deps', () => {
  const src = read('pause-trap-host.ts');
  assert.match(src, /setRepriseEndedSink\(\(p\) => journalPauseEnded\(orchestraHome\(\), p\)\)/);
  assert.match(src, /resumeTurn: async \(\{ run, wsId, text \}\) =>[\s\S]{0,900}wakeHeldForMemory\(ws, deliver, \{ site: 'pause-resume', reenters: false \}\)[\s\S]{0,200}journalResumeTurn\(orchestraHome\(\), run, wsId, out\)/);
  assert.match(read('pause-trap.ts'), /\.\.\.\(deps\.resumeTurn \? \{ resumeTurn: \(i\) => deps\.resumeTurn!\(i\) \} : \{\}\)/);
});

test('#747 agent-sdk: the session stamps the turn it hands to the CLI (the line before the yield) and the turn whose gate it releases — the host\'s own turn clock, independent of the hook spool', () => {
  const src = read('agent-sdk.ts');
  // #1214: the stamp is in `openTurn` (a turn the CLI starts for a message it holds is stamped there too); the generator opens the turn right before it yields.
  assert.match(src, /session\.turnStartedAt = Date\.now\(\);[^\n]*\n}/);
  assert.match(src, /openTurn\(session, msg,[^\n]*\);\n\s*yield handOver\(session, msg,/);
  assert.match(src, /function releaseTurnGate\(session: Session\): void \{\n\s*const openNext = session\.turnGate;\n\s*if \(session\.turnGate !== null\) session\.turnEndedAt = Date\.now\(\);/);
  assert.match(src, /export function sdkTurnClock\(wsId: string\)[\s\S]{0,300}startedAt: session\.turnStartedAt, endedAt: session\.turnEndedAt/);
});
