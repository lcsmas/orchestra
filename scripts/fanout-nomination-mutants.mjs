#!/usr/bin/env node
// #1004 — mutation sweep of "the loop nominates only a head its implementer nominated, that is on the remote, and that carries its own patch; a non-transient `gh pr create` refusal goes back to the implementer": each mutant edits a COPY of src/shared + src/cli
// (nothing in the repo) and must turn src/shared/fanout-loop-nomination.test.ts (the run-cf7c4ac5 replay on the dummy fleet, one arm per rule, the live git port on real git) red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-nomination-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-nomination-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-nomination.test.ts'];
const LP = 'src/shared/fanout-loop.ts', NM = 'src/shared/fanout-loop-nomination.ts', EM = 'src/shared/fanout-loop-empty.ts', LG = 'src/shared/fanout-loop-live-git.ts';
const REMOTE_READ = "deps.git.remoteHead ? await deps.git.remoteHead(t.branch) : await deps.git.head(t.branch); // #1004: the REMOTE's head (what the forge shows), never an unpushed local one";
const ORDER_READ = "deps.git.remoteHead ? await deps.git.remoteHead(t.branch) : await deps.git.head(t.branch); // #1004: « pushed » is the remote's word";

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // R1 — only a nomination (the verb's record, or a mail that names one) makes a head readable; a status / memory warning is life
  ['M01-every-status-is-a-signal', LP, [["const sig = isHeadSignal(s, ticket, m);", "const sig = true; void isHeadSignal;"]]],
  ['M02-signalled-set-for-any-status', LP, [["...(sig ? { signalled: { ...x.loop.signalled, [ticket]: true as const } } : {}), said:", "signalled: { ...x.loop.signalled, [ticket]: true as const }, said:"]]],
  ['M03-a-named-nomination-is-no-signal', NM, [["return /\\bnominated\\b/i.test(m.body);", "return false;"]]],
  ['M04-a-known-head-reads-nothing', NM, [["if (s.tickets[ticket].head || s.loop.emptyHeads?.[ticket] || s.loop.nominated?.[ticket]) return true;", "if (s.loop.nominated?.[ticket]) return true;"]]],
  // R2 — the head is the REMOTE's: a branch not pushed there is never nominated
  ['M05-nominations-read-the-local-head', LP, [["const h = " + REMOTE_READ, "const h = await deps.git.head(t.branch);"]]],
  ['M06-unpushed-signal-never-spent', LP, [["read = true; spend(); // the branch is not on the remote", "read = false; // the branch is not on the remote"]]],
  ['M07-nominate-order-reads-the-local-head', LP, [["const head = " + ORDER_READ, "const head = await deps.git.head(t.branch);"]]],
  ['M08-live-remote-head-is-the-local-one', LG, [["      if (!sha) return null;\n      await refresh(branch);", "      if (!sha) return resolve(branch);\n      await refresh(branch);"]]],
  ['M09-live-remote-head-unreadable-is-not-pushed', LG, [["if (!known) throw new FanoutStateError(`git ls-remote ${remote} failed: the remote head of ${branch} is unknown`);", "if (!known) return null;"]]],
  // R3 — a head whose own patch over the target is empty is an EMPTY head
  ['M10-own-patch-never-empty', EM, [["return (await deps.git.ownPatchEmpty?.(head, target)) === true;", "return false;"]]],
  ['M11-empty-record-forgotten-for-a-merge-only-head', EM, [["if (!head || !(await headHoldsNothing(deps, head, s.target))) { ctx.update(forget); return; }", "if (!head || !(await deps.git.isMerged(head, s.target))) { ctx.update(forget); return; }"]]],
  ['M12-nominate-order-for-a-merge-only-head', LP, [["if (!head || !base || (await headHoldsNothing(deps, head, s.target))) return;", "if (!head || !base || (await deps.git.isMerged(head, s.target))) return;"]]],
  ['M13-live-own-patch-inverted', LG, [["return a && b && SHA.test(a) && SHA.test(b) ? a === b : null;", "return a && b && SHA.test(a) && SHA.test(b) ? a !== b : null;"]]],
  ['M14-live-own-patch-unreadable-is-empty', LG, [["const [c, t] = [await resolve(head), await resolve(target)];\n      if (!c || !t) return null;\n      const mb", "const [c, t] = [await resolve(head), await resolve(target)];\n      if (!c || !t) return true;\n      const mb"]]],
  // R4 — a non-transient `gh pr create` refusal is the implementer's ONE order; a transient one is retried; a process death is no refusal
  ['M15-every-failure-is-transient', NM, [["export const isTransientOpenFailure = (message: string): boolean => TRANSIENT.test(message);", "export const isTransientOpenFailure = (message: string): boolean => true;"]]],
  ['M16-no-failure-is-transient', NM, [["export const isTransientOpenFailure = (message: string): boolean => TRANSIENT.test(message);", "export const isTransientOpenFailure = (message: string): boolean => false;"]]],
  ['M17-refusal-never-ordered', LP, [["    await wake();\n    ctx.update((x) => withLoop(x, { ...x.loop, idle: { ...x.loop.idle, [key]: { wokenAt: deps.now() } } }));", "    ctx.update((x) => withLoop(x, { ...x.loop, idle: { ...x.loop.idle, [key]: { wokenAt: deps.now() } } }));"]]],
  ['M18-process-death-read-as-refusal', LP, [["      if (e instanceof SeatRefusal || e instanceof LoopKilled) throw e; // a process death / a refusal is never a forge answer\n", ""]]],
  ['M19-refusal-record-never-cleared', LP, [["    if (ctx.st().loop.openRefused?.[id]) ctx.update(", "    if (false as boolean && ctx.st().loop.openRefused?.[id]) ctx.update("]]],
  ['M20-order-text-is-not-a-push-order', NM, [["`PUSH ${i.ticket} ${i.head.slice(0, 12)}`", "`NOTE ${i.ticket} ${i.head.slice(0, 12)}`"]]],
  // R5 — the ladder reads a refused PR as the implementer's turn, of THIS head
  ['M21-ladder-keeps-open-pr', LP, [["if ((t.status === 'nominated' || t.status === 'gated') && or && loopSameSha(or.head, t.head)) return at('order'", "if (false as boolean && (t.status === 'nominated' || t.status === 'gated') && or && loopSameSha(or.head, t.head)) return at('order'"]]],
  ['M22-ladder-reads-another-heads-refusal', LP, [["if ((t.status === 'nominated' || t.status === 'gated') && or && loopSameSha(or.head, t.head)) return at('order'", "if ((t.status === 'nominated' || t.status === 'gated') && or) return at('order'"]]],
  // equivalent: the wording of the line that says the branch is not on the remote (the typed event carries the reason that is read)
  ['E01-not-pushed-wording', LP, [["its branch ${t.branch} is not on the remote — nothing to nominate yet", "its branch ${t.branch} is not on the remote — nothing to nominate"]], 'equivalent'],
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
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300) };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'nomination-mutants-'));
const fresh = (id) => {
  const dir = path.join(work, id);
  copyTree(path.join(REPO, 'src', 'shared'), path.join(dir, 'src', 'shared'));
  copyTree(path.join(REPO, 'src', 'cli'), path.join(dir, 'src', 'cli'));
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
};
let bad = 0;
try {
  const base = runTests(fresh('control'));
  const baseOk = base.fail === 0 && base.skipped === 0 && base.pass > 0 && base.pass === base.tests;
  console.log(`CONTROL unmutated: pass=${base.pass} fail=${base.fail} skipped=${base.skipped} -> ${baseOk ? 'CLEAN' : 'DIRTY'}`);
  if (!baseOk) { console.log(base.tail); process.exit(2); }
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
    if (kind === 'equivalent') { if (killed) bad++; console.log(`${killed ? 'UNEXPECTED-KILL' : 'SURVIVED (equivalent, expected)'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`); continue; }
    if (!killed) bad++;
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
const real = MUTANTS.filter((m) => m[3] !== 'equivalent').length;
console.log(bad === 0 ? `MUTANTS: ${real}/${real} killed (+${MUTANTS.length - real} equivalent survived as predicted)` : `MUTANTS: ${bad} BAD of ${MUTANTS.length}`);
process.exit(bad === 0 ? 0 : 1);
