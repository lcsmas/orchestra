#!/usr/bin/env node
// #789 — mutation sweep of "a turn an API error stopped is retried; an errored session is escalated; liveness hears it; an account failing is one incident": each mutant edits a COPY of
// src/shared + src/main + src/cli (nothing in the repo) and must turn src/shared/turn-error-retry.test.ts or src/main/turn-error-retry.test.ts red. Controls: the unmutated copy passes with 0 skipped;
// every anchor matches EXACTLY once; provably equivalent edits must SURVIVE. ONE rig at a time (each mutant is one node test process).
// Run: node scripts/turn-error-retry-mutants.mjs [--only R1,L2] [--check-anchors]   (pnpm run test:turn-error-retry-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureReport, linkRuntime } from './mutant-rig-copy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/turn-error-retry.test.ts', 'src/main/turn-error-retry.test.ts'];
const POL = 'src/shared/turn-error-retry.ts', HOST = 'src/shared/turn-error-host.ts', LIVE = 'src/shared/bus-liveness.ts', SDK = 'src/main/agent-sdk.ts', ROSTER = 'src/main/bus-liveness-roster.ts', SWEEP = 'src/main/bus-liveness.ts', MAIN = 'src/main/turn-error-retry.ts', IDX = 'src/main/host-services.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // rule 1 — a transient error is retried with backoff, the same input, a typed event per attempt
  ['R1-malformed-200-not-transient', POL, [["empty or malformed response|", ""]]],
  ['R2-429-is-retried', POL, [["return s >= 500 || s === 408;", "return s >= 500 || s === 408 || s === 429;"]]],
  ['R3-backoff-flat', POL, [["[30_000, 120_000, 600_000];", "[30_000, 30_000, 30_000];"]]],
  ['R4-retry-loses-the-first-input', HOST, [["const input = prior?.input || e.input || '';", "const input = e.input || '';"]]],
  ['R5-retry-never-sent', HOST, [["try { p = deps.resend(wsId, f.input); }", "try { p = Promise.resolve(); }"]]],
  ['R6-retry-not-journaled', HOST, [["deps.journal({ type: 'turn-retry',", "deps.journal({ type: 'recovered',"]]],
  ['R7-a-spent-retry-not-counted', HOST, [["noteTurnError(wsId, { message: f.message, apiErrorStatus: f.status, input: f.input });\n      })", "void 0;\n      })"]]],
  ['R8-clean-turn-keeps-the-failure', HOST, [["    failures.delete(wsId);\n    counters.recovered++;", "    counters.recovered++;"]]],
  ['R9-error-result-never-fed', SDK, [["noteTurnError(session.wsId, { message: errEv.message,", "void ({ message: errEv.message,"]]],
  ['R10-429-fed-to-the-ladder', SDK, [["if (errEv.apiErrorStatus !== 429) {", "if (true as boolean) {"]]],
  ['R11-retry-is-not-the-automatic-send', SDK, [["configureTurnErrorRetry({ resend: (wsId, text) => sdkSend(wsId, text) });", "configureTurnErrorRetry({ resend: async () => {} });"]]],
  // rule 2 — errored after the last retry, escalated at once then every 30 min
  ['E1-no-immediate-escalation', HOST, [["message: e.message.slice(0, 200) });\n    escalateOne(wsId, f, now);\n  }", "message: e.message.slice(0, 200) });\n  }"]]],
  ['E2-never-re-escalated', POL, [["return last === null || now - last >= ERRORED_REESCALATE_MS;", "return last === null;"]]],
  ['E3-escalated-every-sweep', POL, [["return last === null || now - last >= ERRORED_REESCALATE_MS;", "return true;"]]],
  ['E4-outside-send-keeps-errored', HOST, [["    if (f.timer) deps.clearTimer(f.timer);\n    failures.delete(wsId);\n  }\n\n  /** The level-triggered", "    if (f.timer) deps.clearTimer(f.timer);\n  }\n\n  /** The level-triggered"]]],
  ['E5-outside-send-never-reported', SDK, [["Promise<string> {\n  noteExternalSend(wsId);", "Promise<string> {\n  void wsId;"]]],
  ['E6-escalation-without-the-error', POL, [["— \"${one}\". It makes", ". It makes"]]],
  ['E7-errored-not-journaled', HOST, [["deps.journal({ type: 'turn-errored',", "deps.journal({ type: 'turn-retry',"]]],
  ['E8-dot-stays-running', SDK, [["              settleErroredTurn(session.wsId);\n", ""]]],
  ['E9-peers-keep-idle', 'src/main/workspaces.ts', [["...(erroredInfoOf(w.id) ? { errored: erroredInfoOf(w.id) as { since: number; message: string } } : {}),", ""]]],
  ['E10-sweep-not-started', IDX, [["  startTurnErrorRetry();\n", ""]]],
  // rule 3 — liveness treats an errored session like a silent one
  ['L1-errored-running-is-trusted', LIVE, [["if (m.running && m.erroredSince === undefined) {", "if (m.running) {"]]],
  ['L2-errored-clock-from-activity', LIVE, [["const last = m.erroredSince ?? m.lastActivityAt ?? m.appStartedAt;", "const last = m.lastActivityAt ?? m.appStartedAt;"]]],
  ['L3-errored-masked-by-a-working-fleet', LIVE, [["if (m.fleetActive && m.erroredSince === undefined) return", "if (m.fleetActive) return"]]],
  ['L4-roster-drops-the-errored-clock', ROSTER, [["        erroredSince: erroredSinceOf(ws.id),\n", ""]]],
  ['L5-sweep-drops-the-errored-clock', SWEEP, [["      erroredSince: m.erroredSince,\n", ""]]],
  // rule 4 — an account failing across sessions is ONE incident
  ['I1-reported-per-error', POL, [["const report = !next.reported && next.sessions.length >= INCIDENT_MIN_SESSIONS;", "const report = next.sessions.length >= INCIDENT_MIN_SESSIONS;"]]],
  ['I2-one-session-is-a-gateway', POL, [["export const INCIDENT_MIN_SESSIONS = 2;", "export const INCIDENT_MIN_SESSIONS = 1;"]]],
  ['I3-incident-never-ends', POL, [["const cont = prev && e.at - prev.lastAt <= INCIDENT_GAP_MS ? prev : undefined;", "const cont = prev;"]]],
  ['I4-all-accounts-one-incident', HOST, [["const account = deps.accountOf(wsId);", "const account = 'pool';"]]],
  ['I5-incident-not-journaled', HOST, [["deps.journal({ type: 'gateway-incident',", "deps.journal({ type: 'recovered',"]]],
  ['I6-incident-not-shown', HOST, [["deps.notify('Gateway incident', incidentBody(folded.next));", "void incidentBody;"]]],
  ['I7-incident-count-not-counted', POL, [["count: cont.count + 1, lastAt: e.at }", "count: cont.count, lastAt: e.at }"]]],
  // equivalent: the toast's title is not what is read (the body is)
  ['Q1-toast-title-wording', HOST, [["deps.notify('Gateway incident',", "deps.notify('Gateway INCIDENT',"]], 'equivalent'],
  ['Q2-log-line-wording', MAIN, [["log.warn(`turn-error-retry: ${title}: ${body}`);", "log.warn(`turn-error-retry! ${title}: ${body}`);"]], 'equivalent'],
];

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, e.name), d = path.join(to, e.name);
    if (e.isDirectory()) copyTree(s, d); else fs.copyFileSync(s, d);
  }
}
const count = (src, s) => src.split(s).length - 1;
function anchorsOk() {
  let bad = 0, total = 0;
  for (const [id, file, edits] of MUTANTS) for (const [from] of edits) {
    total++;
    const n = count(fs.readFileSync(path.join(REPO, file), 'utf8'), from);
    if (n !== 1) { bad++; console.log(`ANCHOR-BAD ${id}: ${file} matches ${n}× (need exactly 1): ${JSON.stringify(from.slice(0, 80))}`); }
  }
  console.log(`ANCHORS: ${total - bad}/${total} resolve exactly once`);
  return bad === 0;
}
if (args.includes('--check-anchors')) process.exit(anchorsOk() ? 0 : 1);
if (!anchorsOk()) process.exit(2);

function runTests(dir) {
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...TESTS], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const nn = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout)?.[1] ?? NaN);
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300), report: () => failureReport(r.stdout || '', r.stderr || '') };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'turn-error-mutants-'));
const fresh = (id) => {
  const dir = path.join(work, id);
  for (const d of ['shared', 'main', 'cli']) copyTree(path.join(REPO, 'src', d), path.join(dir, 'src', d));
  linkRuntime(REPO, dir);
  return dir;
};
let bad = 0;
try {
  const control = fresh('control');
  const base = runTests(control);
  fs.rmSync(control, { recursive: true, force: true });
  const baseOk = base.fail === 0 && base.skipped === 0 && base.pass > 0 && base.pass === base.tests;
  console.log(`CONTROL unmutated: pass=${base.pass} fail=${base.fail} skipped=${base.skipped} -> ${baseOk ? 'CLEAN' : 'DIRTY'}`);
  if (!baseOk) { console.log(`CONTROL failures (rc=${base.rc}, tests=${base.tests}):\n${base.report()}\n${base.tail}`); process.exit(2); }
  for (const [id, file, edits, kind] of MUTANTS) {
    if (only && !only.has(id.split('-')[0])) continue;
    const dir = fresh(id);
    const target = path.join(dir, file);
    let src = fs.readFileSync(target, 'utf8');
    for (const [from, to] of edits) {
      if (count(src, from) !== 1) throw new Error(`PATTERN-GONE ${id}: ${file}: ${JSON.stringify(from.slice(0, 70))}`);
      src = src.replace(from, () => to);
    }
    fs.writeFileSync(target, src);
    const r = runTests(dir);
    const killed = r.fail > 0 || r.rc !== 0;
    fs.rmSync(dir, { recursive: true, force: true });
    if (kind === 'equivalent') { if (killed) bad++; console.log(`${killed ? 'UNEXPECTED-KILL' : 'SURVIVED (equivalent, expected)'} ${id.padEnd(40)} fail=${r.fail}/${r.tests}`); continue; }
    if (!killed) bad++;
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${id.padEnd(40)} fail=${r.fail}/${r.tests}`);
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
const real = MUTANTS.filter((m) => m[3] !== 'equivalent').length;
console.log(bad === 0 ? `MUTANTS: ${real}/${real} killed (+${MUTANTS.length - real} equivalent survived as predicted)` : `MUTANTS: ${bad} BAD of ${MUTANTS.length}`);
process.exit(bad === 0 ? 0 : 1);
