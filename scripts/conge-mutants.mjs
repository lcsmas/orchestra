#!/usr/bin/env node
// #350 — mutation sweep of the Congé: each mutant edits a COPY of src/ (nothing in the repo) and must turn src/main/worker-release.test.ts + src/shared/worker-release.test.ts red (the real CLI against a real host process).
// Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one equivalent edit must SURVIVE.
// Each mutant runs the test(s) named in PROVES (the whole suite per mutant is too long for one CI job); the control runs everything.
// Run: node scripts/conge-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:conge-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureReport, linkRuntime } from './mutant-rig-copy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/main/worker-release.test.ts', 'src/shared/worker-release.test.ts'];
const RU = 'src/shared/worker-release.ts', NP = 'src/shared/naming-policy.ts', CO = 'src/main/worker-release.ts', WS = 'src/main/workspaces.ts', HS = 'src/main/host-services.ts', IX = 'src/cli/index.ts', BV = 'src/cli/bus-verbs.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // who may be given a Congé
  ['M01-not-agent-spawned-accepted', RU, [["if (!isAgentSpawned(ws)) return", "if (false as boolean) return"]]],
  ['M02-parentId-read-as-a-spawn', RU, [["if (!namedAtSpawn(ws)) return false;", "if (!namedAtSpawn(ws)) return 'parentId' in ws;"]]],
  ['M03-a-parent-rename-reads-as-a-spawn', NP, [["...(pin.namedByParent && !ws.namedByParent ? { namedByRename: true } : {}),", ""]]],
  ['M04-sandbox-accepted', RU, [["if (ws.host) return", "if (false as boolean) return"]]],
  ['M05-boucle-member-accepted', RU, [["?.noAgent === true) return", "?.noAgent === (0 as unknown)) return"]]],
  ['M06-no-launcher-accepted', RU, [["if (!launcherOf(ws, lookup)) return", "if (false as boolean) return"]]],
  ['M07-archived-parent-is-a-launcher', RU, [["return p && !p.archived ? p : undefined;", "return p;"]]],
  ['M08-archived-target-accepted', RU, [["if (ws.archived) return `", "if (false as boolean) return `"]]],
  ['M09-refusal-exits-zero', CO, [["{ ok: false, error: r.reason }", "{ ok: true, result: r.reason }"]]],
  ['M10-human-release-records-host', CO, [["caller || (ws && launcherOf(ws, lookup)?.id) || 'host'", "caller || 'host'"]]],
  ['M11-repeat-makes-a-new-conge', CO, [["if (!db || !dispatchedSince(db, ws)) return { ok: true, conge: held };", "void held;"]]],
  // when it is carried out
  ['M12-running-is-not-a-turn', RU, [["ws.status === 'running' || ", ""]]],
  ['M13-waiting-is-not-a-turn', RU, [[" || ws.status === 'waiting'", ""]]],
  ['M14-queued-prompt-ignored', RU, [[" || !!ws.sdkPendingPrompts?.length", ""]]],
  ['M15-descendants-ignored', CO, [["for (const w of [ws, ...liveDescendants(id, store.workspaces)]) {\n    if (pauseRefusal", "for (const w of [ws]) {\n    if (pauseRefusal"], ["return [ws, ...liveDescendants(id, store.workspaces)].every(", "return [ws].every("]]],
  ['M16-pause-ignored', CO, [["if (pauseRefusal(w, 'auto') !== null) return 'run paused';", ""], [" && pauseRefusal(w, 'auto') === null", ""]]],
  ['M17-paused-worker-unarchived', CO, [["if (pauseRefusal(ws, 'auto') !== null) return; // a Pause", "// a Pause"]]],
  ['M18-reliquats-not-waited', CO, [["if (!settled || !stillFree(id)) return;", "if (!stillFree(id)) return;"]]],
  ['M19-background-task-ignored', CO, [["if (sdkHasBackgroundTasks(w.id)) return", "if (false as boolean && sdkHasBackgroundTasks(w.id)) return"]]],
  ['M35-descendant-background-task-ignored', CO, [["sdkHasBackgroundTasks(w.id)) return", "sdkHasBackgroundTasks(id)) return"]]],
  ['M36-descendant-reliquats-not-waited', CO, [["for (const w of [ws, ...liveDescendants(id, store.workspaces)]) if (!w.host", "for (const w of [ws]) if (!w.host"]]],
  ['M37-subtree-not-released', WS, [["if (given?.conge && ws.id !== given.id && isAgentSpawned(ws)) {", "if (false as boolean && given?.conge && isAgentSpawned(ws)) {"]]],
  ['M38-not-rechecked-after-the-stops', CO, [["if (!stillFree(id)) return; // the stops", "// the stops"]]],
  ['M21-keeper-not-asked', CO, [["if (await keeperInTurn(w.id)) return", "if (false as boolean && (await keeperInTurn(w.id))) return"]]],
  ['M22-boucle-command-ignored', CO, [["if (w.noAgent && noAgentRunner().running(w.id)) return", "if (false as boolean && noAgentRunner().running(w.id)) return"]]],
  ['M23-sweeper-not-started', HS, [["  startWorkerReleaseSweeper(); // #350", "  // #350"]]],
  // dispatch wins
  ['M24-dispatch-never-seen', CO, [["const seq = ws.congeBusSeq ?? 0;", "const seq = Number.MAX_SAFE_INTEGER;"]]],
  ['M25-earlier-dispatch-counted', CO, [["const seq = ws.congeBusSeq ?? 0;", "const seq = 0;"]]],
  ['M26-forwarded-copy-counted', CO, [["AND o.sender = m.sender ", "AND o.sender = 'nobody' "]]],
  ['M27-the-subtree-comes-back', CO, [["await unarchiveWorkspace(ws.id, { alone: true });", "await unarchiveWorkspace(ws.id);"]]],
  ['M28-released-worker-stays-archived', CO, [["await unarchiveWorkspace(ws.id, { alone: true });", "void unarchiveWorkspace;"]]],
  ['M29-host-hides-the-released', WS, [[".filter((w) => !w.archived || w.conge?.outcome === 'archived')", ".filter((w) => !w.archived)"]]],
  ['M30-any-kind-reaches-the-released', IX, [["if (!resolved.ok && dispatch) {", "if (!resolved.ok) {"]]],
  ['M31-its-closed-run-refuses-the-dispatch', BV, [["...(a.toReleased ? [] : [a.toRunId, a.to])", "...[a.toRunId, a.to]"]]],
  ['M39-its-parents-closed-run-refuses-the-dispatch', BV, [["...(a.toReleased ? [] : [a.toRunId, a.to])", "...(a.toReleased ? [a.toRunId === a.to ? null : a.toRunId] : [a.toRunId, a.to])"]]],
  ['M40-an-earlier-dispatch-resurrects-a-descendant', WS, [["outcome: 'archived' }, congeBusSeq: busSeq() };", "outcome: 'archived' }, congeBusSeq: given.congeBusSeq };"]]],
  ['M41-a-sandbox-descendant-never-settles', CO, [["if (!w.host && !(await", "if (!(await"]]],
  ['M42-it-cannot-report-to-its-dispatcher', BV, [["return sent ? { ...ctx,", "return sent && a.kind === ('never' as string) ? { ...ctx,"]]],
  ['M43-anyone-is-reached-through-a-dispatch', BV, [["recipient = ? AND sender = ?", "recipient = ? AND ? IS NOT NULL"]]],
  // the record
  ['M32-outcome-never-archived', WS, [["outcome: given ? 'archived' : 'cancelled' }", "outcome: 'cancelled' }"]]],
  ['M33-manual-archive-reads-as-applied', WS, [["outcome: given ? 'archived' : 'cancelled' }", "outcome: 'archived' }"]]],
  ['M34-manual-unarchive-keeps-the-conge', WS, [["...(ws.conge && ws.conge.outcome !== 'cancelled' ? { conge:", "...(ws.conge && ws.conge.outcome === ('never' as string) ? { conge:"]]],
  // equivalent: the wording of a log line
  ['E01-log-wording', CO, [["clog.info(`Congé given to ", "clog.info(`Congé granted to "]], 'equivalent'],
];
const IDLE = 'an idle worker is archived', REFUSALS = 'each refusal exits non-zero', HOLDS = 'a queued prompt, a background task', BACK = 'brings back that worker alone';
const RULES = 'launcherOf / workerReleaseRefusal', PAUSED = 'a paused run archives nothing', SENT = 'a dispatch after the Congé', MANUAL = 'a manual archive cancels', DEEP = 'a descendant’s background task';
/** Mutant number → the test-name pattern that must go red. */
const PROVES = {
  M01: REFUSALS, M02: 'isAgentSpawned: the spawn marks', M03: 'a parent RENAME', M04: REFUSALS, M05: REFUSALS, M06: RULES, M07: RULES, M08: RULES, M09: REFUSALS, M10: 'a human shell records', M11: 'a second release right after',
  M12: 'inTurn: running', M13: 'inTurn: running', M14: HOLDS, M15: 'waits for a descendant in a turn', M16: PAUSED, M17: PAUSED, M18: 'a live Reliquat is waited for', M19: HOLDS, M20: HOLDS, M21: HOLDS,
  M22: 'a Boucle workspace whose command runs', M23: 'startHostServices starts', M24: SENT, M25: SENT, M26: 'forwarded by a re-parent', M27: BACK, M28: BACK, M29: BACK, M30: BACK, M31: BACK,
  M32: IDLE, M33: MANUAL, M34: MANUAL, M35: DEEP, M36: DEEP, M37: BACK, M38: 'a turn that starts while the sessions',
  M39: 'a dispatch from above reaches', M40: 'had before the archive', M41: 'a sandbox descendant', M42: 'reports to its dispatcher', M43: 'reports to its dispatcher', E01: IDLE,
};

const editsOf = ([, file, edits]) => edits.map(([from, to]) => [file, from, to]);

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
  for (const m of MUTANTS) for (const [file, from] of editsOf(m)) {
    total++;
    const n = count(fs.readFileSync(path.join(REPO, file), 'utf8'), from);
    if (n !== 1) { bad++; console.log(`ANCHOR-BAD ${m[0]}: ${file} matches ${n}× (need exactly 1): ${JSON.stringify(from.slice(0, 80))}`); }
  }
  // a pattern naming no test would run nothing and read as a survivor
  const titles = TESTS.flatMap((f) => [...fs.readFileSync(path.join(REPO, f), 'utf8').matchAll(/^test\('((?:[^'\\]|\\.)*)'/gm)].map((t) => t[1]));
  for (const m of MUTANTS) {
    const pattern = PROVES[m[0].split('-')[0]];
    if (!pattern || !titles.some((t) => new RegExp(pattern).test(t))) { bad++; console.log(`PATTERN-BAD ${m[0]}: no test title matches ${JSON.stringify(pattern)}`); }
  }
  console.log(`ANCHORS: ${total - bad}/${total} resolve exactly once`);
  return bad === 0;
}
if (args.includes('--check-anchors')) process.exit(anchorsOk() ? 0 : 1);
if (!anchorsOk()) process.exit(2);

function buildCli(dir) {
  const r = spawnSync(process.execPath, [path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'vite.cli.config.ts', '--logLevel', 'error'], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`CLI build failed in ${dir}: ${r.stderr}`);
}
function runTests(dir, pattern) {
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...(pattern ? [`--test-name-pattern=${pattern}`] : []), ...TESTS], {
    cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 180_000, killSignal: 'SIGKILL',
    env: { ...process.env, ...(pattern ? { CONGE_UNTIL_MS: '6000' } : {}) }, // a killed mutant fails by waiting: not 15 s
  });
  const nn = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout)?.[1] ?? NaN);
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300), report: () => failureReport(r.stdout || '', r.stderr || '') };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'conge-mutants-'));
let controlCli = '';
const fresh = (id) => {
  const dir = path.join(work, id);
  copyTree(path.join(REPO, 'src'), path.join(dir, 'src'));
  copyTree(path.join(REPO, 'scripts', 'testkit'), path.join(dir, 'scripts', 'testkit'));
  for (const f of ['package.json', 'tsconfig.json', 'vite.cli.config.ts']) fs.copyFileSync(path.join(REPO, f), path.join(dir, f));
  linkRuntime(REPO, dir);
  if (controlCli) { fs.mkdirSync(path.join(dir, 'dist-electron'), { recursive: true }); fs.copyFileSync(controlCli, path.join(dir, 'dist-electron', 'cli.js')); }
  return dir;
};
let bad = 0;
try {
  const control = fresh('control');
  buildCli(control);
  controlCli = path.join(control, 'dist-electron', 'cli.js');
  const base = runTests(control);
  const baseOk = base.fail === 0 && base.skipped === 0 && base.pass > 0 && base.pass === base.tests;
  console.log(`CONTROL unmutated: pass=${base.pass} fail=${base.fail} skipped=${base.skipped} -> ${baseOk ? 'CLEAN' : 'DIRTY'}`);
  if (!baseOk) { console.log(`CONTROL failures (rc=${base.rc}, tests=${base.tests}):\n${base.report()}\n${base.tail}`); process.exit(2); }
  for (const m of MUTANTS) {
    const [id, , , kind] = m;
    if (only && !only.has(id.split('-')[0])) continue;
    const dir = fresh(id);
    for (const [file, from, to] of editsOf(m)) {
      const target = path.join(dir, file);
      const src = fs.readFileSync(target, 'utf8');
      if (count(src, from) !== 1) throw new Error(`PATTERN-GONE ${id}: ${file}: ${JSON.stringify(from.slice(0, 70))}`);
      fs.writeFileSync(target, src.replace(from, () => to));
    }
    if (editsOf(m).some(([file]) => file.startsWith('src/cli/'))) buildCli(dir);
    const r = runTests(dir, PROVES[id.split('-')[0]]);
    const killed = r.fail > 0 || r.rc !== 0;
    if (kind === 'equivalent') { if (killed) bad++; console.log(`${killed ? 'UNEXPECTED-KILL' : 'SURVIVED (equivalent, expected)'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`); continue; }
    if (!killed) bad++;
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
const real = MUTANTS.filter((m) => m[3] !== 'equivalent').length;
console.log(bad === 0 ? `MUTANTS: ${real}/${real} killed (+${MUTANTS.length - real} equivalent survived as predicted)` : `MUTANTS: ${bad} BAD of ${MUTANTS.length}`);
process.exit(bad === 0 ? 0 : 1);
