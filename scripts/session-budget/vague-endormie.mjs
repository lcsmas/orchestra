// Vague-endormie rig (#428): the PRODUCTION asleep-vague sweep over the REAL session path (real `sdkSend` → keeper → real `claude` CLI against the fake API, zero tokens) with a REAL bus file.
// Seven vagues (a coordinator + one member each), delays shortened to quiet 10 s / process bound 45 s; the clauses are judged on what the fleet observes — a Relance turn in the COORDINATOR's conversation:
//   asleep      a member idle with an unfinished task, nothing alive ⇒ the coordinator gets ONE Relance naming the task, since when and the member's last activity (and `bus-status`'s view says asleep + since)
//   episode     the same vague stays asleep for two more delays ⇒ still ONE Relance; a member resuming ENDS the episode; it falls quiet again ⇒ a second, NEW episode ⇒ a second Relance
//   active      a member runs a turn for 26 s (longer than the delay) ⇒ nobody is told while it runs; told once it has been quiet for the delay
//   process     a live detached script protects the vague (member quiet LONGER than the delay, script alive ⇒ no turn) until 45 s of inactivity, then the coordinator is told and the Relance NAMES the script
//   background  a member ends its turn on a `run_in_background` command (a task its CLI tracks): no turn while it runs, then at the bound the Relance names it
//   delay       a coordinator is told only once its members were quiet for the delay (measured at the delivery)      restart  the sweep's state wiped, its file kept ⇒ the episode already nudged is not nudged again
//   human       a coordinator with NO parent: declared (bus-status view says so) but never told
//   finished    the member reported done on the real bus ⇒ never told      untasked   a hand-made workspace with no dispatched task ⇒ never told
// `--proof` adds the CONTROL arm (mechanism never started: nobody gets a turn although every vague was quiet past the delay and the process bound lapsed) and the must-FAIL mutant arms (load-time edits of the
// shipped source: the arm named for the clause must go RED).
//   node scripts/session-budget/vague-endormie.mjs [--proof] [--verbose]
import path from 'node:path';
import { runVagueArm, ensureBuilt } from './harness.mjs';
import { roleFromEnv, emitRoleLine, voidExit } from '../lib/host-role.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const proof = process.argv.includes('--proof');
// #847: HOST_ROLE=app|hostd (+ HOST_CLIENT=none|attached) — the same rig with the daemon as the host; the result line of the role is printed (and appended to $HOST_ROLE_RECORD)
const { role, client } = roleFromEnv();
const hostRole = { role, client };
const RIG = 'test:vague';

export function judgeVague(r) {
  const s = r.sample ?? {};
  const t = (x) => x ?? '';
  return {
    // the fixture could have fired: the member of b / d / e had been quiet for longer than the delay when sampled, and b's script was really alive
    sampled: s.aTold === true && s.quietAgeMs?.b > r.quietMs && s.quietAgeMs?.d > r.quietMs && s.quietAgeMs?.e > r.quietMs && s.bScriptAlive === true && r.scriptAliveAtStart === true,
    // hostd: the daemon (identity + socket) is still the host at the end — a daemon stopped mid-rig is RED here
    ...(r.hostRole === 'hostd' ? { daemon: r.daemon?.ok === true } : {}),
    asleep: r.vagues?.a?.relances >= 1 && /TASK-a: finish the a fix and push/.test(t(r.aText)) && /asleep since \d\d:\d\d:\d\d UTC/.test(t(r.aText)) && /impl-a — .* last activity \d\d:\d\d:\d\d UTC/.test(t(r.aText)) && r.aCoordinatorSessionLive === true && r.aView?.nudgedAt != null && Array.isArray(r.aView?.unfinished) && r.aView.unfinished.length === 1 && typeof r.aView?.since === 'number',
    episode: r.aBeforeResume === 1 && r.aEpisodeStillOpen === true && r.aEpisodeEndedByResume === true && r.aSecondEpisodeTold === true && r.aFinal === 2,
    // the 10-minute delay (10 s here) on the REAL path: a coordinator is told only once its members have been quiet for the delay — a and c (c's quiet starts AFTER the mechanism runs)
    delay: r.deliverAgeMs?.a >= r.quietMs - 500 && r.deliverAgeMs?.c >= r.quietMs - 500,
    // a restart of the app: the episode already nudged is kept (and shown) and not nudged again; the other vagues are not re-nudged either
    restart: r.aAfterRestart === 1 && r.aEpisodeKeptAcrossRestart === true && r.restartRelancesElsewhere?.b === 1 && r.restartRelancesElsewhere?.c === 1 && r.restartRelancesElsewhere?.f === 1,
    // a coordinator with NO parent (the human's conversation): the vague is DECLARED (bus-status view) but the coordinator never gets a turn
    human: s.quietAgeG > r.quietMs && r.gView?.relance === 'no-parent' && r.gView?.nudgedAt === null && !r.deliverAgeMs?.hasOwnProperty('g') && r.vagues?.g?.relances === 0 && r.vagues?.g?.coordinatorTurnEnds === 0,
    // a task the member's CLI session tracks (run_in_background) protects like a live process, then is named
    background: r.fBackgroundTaskAtStart === true && s.fBackgroundTask === true && s.turns?.f === 0 && !s.delivered?.includes('f') && r.fToldAfterBound === true && r.vagues?.f?.relances === 1 && /a background task of impl-f, tracked by its session/.test(t(r.fText)) && !/no live process/.test(t(r.fText)) && r.fQuietAgeAtTold >= r.processMs - 1500,
    active: s.cStatus === 'running' && s.quietAgeC > r.quietMs && s.turns?.c === 0 && !s.delivered?.includes('c') && r.cToldAfterQuiet === true && r.vagues?.c?.relances === 1,
    process: s.turns?.b === 0 && !s.delivered?.includes('b') && r.bToldAfterBound === true && r.vagues?.b?.relances === 1 && /VAGSCRIPT-b-1/.test(t(r.bText)) && /Processes still alive:/.test(t(r.bText)) && r.bQuietAgeAtTold >= r.processMs - 1500,
    finished: r.vagues?.d?.relances === 0 && r.vagues?.d?.coordinatorTurnEnds === 0,
    untasked: r.vagues?.e?.relances === 0 && r.vagues?.e?.coordinatorTurnEnds === 0,
  };
}
/** The control: same fixture, mechanism never started ⇒ every vague was quiet past the delay (proven), b's script outlived the process bound (proven), and NOBODY got a turn. */
export function judgeControl(r) {
  const q = r.finalQuietAgeMs ?? {};
  return {
    'could-have-fired': ['a', 'b', 'c', 'd', 'e', 'f', 'g'].every((v) => q[v] > r.quietMs * 2) && q.b > r.processMs && r.bScriptAlive === true,
    'nobody-gets-a-turn': ['a', 'b', 'c', 'd', 'e', 'f', 'g'].every((v) => r.vagues?.[v]?.relances === 0 && r.vagues?.[v]?.coordinatorTurnEnds === 0),
  };
}
// the mutant arms: load-time edits of the shipped source (mutants.mjs); each must turn ONLY the named clauses red
export const MUTANT_ARMS = [
  ['vague-no-episode', ['episode']],
  ['vague-ignore-process', ['process']],
  ['vague-ignore-active', ['active']],
  ['vague-coordinator-resume-ends', ['episode']],
  ['vague-no-quiet-delay', ['delay']],
  ['vague-no-persist', ['restart']],
  ['vague-ignore-background-task', ['background']],
  ['vague-parentless-told', ['human']],
];

ensureBuilt(repo);
let bad = 0;
let ran = false;
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
async function arm(label, o, judge, wantFail) {
  if (only && label !== only) return;
  ran = true;
  const res = await runVagueArm({ repo, arm: label, timeoutMs: 280_000, hostRole: o.hostRole ?? hostRole, ...o });
  const r = res.vague;
  if (r?.hostVoid) voidExit(RIG, role, client, r.hostVoid);
  if (wantFail === 'red') {
    // the must-FAIL arm of the daemon role: the daemon stopped mid-rig must NEVER read PASS (no result line, an error, or a red clause all count)
    // RED only counts when the stop REALLY fired (a broken arm — no build, a crash before the stop — must not read as a green proof)
    const failed = !res.injected ? ['stop-never-fired'] : !res.error && r && !r.error ? Object.entries(judge(r)).filter(([, ok]) => !ok).map(([k]) => k) : ['no-result'];
    if (!res.injected) { bad++; console.log(`${label}: BROKEN — the daemon stop never fired (${String(res.error ?? r?.error ?? 'no result').slice(0, 200)})`); return; }
    if (!failed.length) bad++;
    console.log(`${label}: ${failed.length ? `RED [${failed.join(', ')}]` : 'PASS'} (${failed.length ? 'expected' : 'UNEXPECTED — a stopped daemon read PASS'})${failed.includes('no-result') ? ` — ${String(res.error ?? r?.error ?? 'no result').slice(0, 160)}` : ''}`);
    return;
  }
  if (res.void || res.error || !r || r.error) {
    bad++;
    console.log(`${label}: BROKEN ${res.error ?? r?.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`);
    if (r) console.log(`  ${JSON.stringify(r)}`);
    return;
  }
  const v = judge(r);
  const failed = Object.entries(v).filter(([, ok]) => !ok).map(([k]) => k);
  const ok = wantFail === 'pass' ? failed.length === 0 : wantFail.every((w) => failed.includes(w));
  if (!ok) bad++;
  console.log(`${label}: ${failed.length ? `FAIL [${failed.join(', ')}]` : 'PASS'} (${ok ? 'expected' : `UNEXPECTED — wanted ${wantFail === 'pass' ? 'PASS' : `FAIL incl. [${wantFail.join(', ')}]`}`})`);
  if (!ok || process.argv.includes('--verbose')) console.log(`  ${JSON.stringify(r)}`);
}
await arm('vague', {}, judgeVague, 'pass');
if (proof) {
  await arm('vague-control-off', { vague: false }, judgeControl, 'pass');
  // the mutants edit the shipped sweep, whatever the host: they run under the app role only
  if (role === 'app') for (const [m, want] of MUTANT_ARMS) await arm(m, { mutant: m }, judgeVague, want);
}
// the must-FAIL arm of the daemon role: SIGTERM to the daemon 20 s into the run (the scenario takes minutes) — the rig must read RED
if (role === 'hostd' && (proof || process.argv.includes('--stop-daemon') || only === 'vague-daemon-stopped')) await arm('vague-daemon-stopped', { hostRole: { role, client, stopAtMs: 20_000 } }, judgeVague, 'red');
if (only && !ran) { console.log(`--only ${only}: no such arm`); process.exit(2); }
console.log(bad ? `vague: DIRTY (${bad})` : 'vague: CLEAN');
emitRoleLine({ rig: only ? `${RIG}#${only}` : RIG, role, client, verdict: bad ? 'FAIL' : 'PASS', why: `${proof ? 'proof' : 'plain'} run, ${bad ? `${bad} arm(s) unexpected` : 'every arm as expected'}` });
process.exit(bad ? 1 : 0);
