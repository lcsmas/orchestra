// In-flight keys rig (#1215): Ctrl/Cmd+Enter and Escape while the agent works — the window's handlers, the real session path, keeper and
// `claude` CLI against the fake API (zero tokens). Judged on what the MODEL received (and when, against a real running command), on the
// bubbles the window folds, and on the built CLI for the human-only rule. One line per clause:
//   background  read before the command ends; the command moves to the background and finishes
//   cut         during a reply with no command: the reply is cut, the message read at once, no error row
//   cutSlow     the message that cut a reply keeps the turn (running, gated) until its own reply ends
//   theirs      an agent's `agent send` and a waiting slash command are not taken along
//   joined      the waiting messages + the draft reach the model as ONE message, in order, once each; one bubble each
//   gone        a message no longer waiting when it is taken back is not sent
//   read        a message read just before Ctrl+Enter is not sent again
//   empty       an empty composer sends the waiting messages at once
//   humanOnly   an agent's `agent send-now` is refused and agent / host prompts never background the command; a human's shell is obeyed
//   escape      the turn stops, then the waiting messages are read in order
//   escapeAlone with none waiting it stays stopped
// `--proof` adds the must-FAIL mutant arms, each on the scenarios it breaks.
//   node scripts/session-budget/inflight-keys.mjs [--proof] [--verbose] [--only <clause,…>]
import path from 'node:path';
import { runInflightKeysArm, ensureBuilt } from './harness.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const all = (xs, v) => Array.isArray(xs) && xs.length > 0 && xs.every((x) => x === v);

export const CLAUSES = {
  background: (r) => r.duringCommand === true && r.movedToBackground === true && r.commandFinished === true,
  cut: (r) => r.errors?.length === 0 && r.readAfterMs < 3000 && r.replies === 0 && r.once === 1 && r.running === false,
  cutSlow: (r) => r.errors?.length === 0 && r.gated === true,
  theirs: (r) => JSON.stringify(r.took) === JSON.stringify(['WAIT-theirs', 'DRAFT-theirs']),
  joined: (r) => r.waitingBefore === 2 && r.duringCommand === true && r.joinedMessage === true && r.order === true && all(r.once, 1) && r.waitingAfter === 0
    && JSON.stringify(r.bubbles.slice(1)) === JSON.stringify(['WAIT1-join', 'WAIT2-join', 'DRAFT-join'].map((text) => ({ text, queued: false }))),
  gone: (r) => r.removed === true && r.first === 1 && r.second === 0 && r.draft === 1,
  read: (r) => r.times === 1 && r.draft === 1,
  empty: (r) => r.duringCommand === true && r.order === true && all(r.once, 1) && r.emptyBubble === false && r.waitingAfter === 0,
  humanOnly: (r) => r.agent?.code !== 0 && /only the human/.test(r.agent?.stderr ?? '') && r.agentTextSeen === 0 && r.movedToBackground === false
    && r.shell?.code === 0 && r.shellDuringCommand === true,
  escape: (r) => r.interrupted === true && r.commandKilled === true && r.order === true && all(r.once, 1) && r.waitingAfter === 0,
  escapeAlone: (r) => r.requestsAfter === 0 && r.commandKilled === true && r.running === false,
};

/** mutant (mutants.mjs) → the scenarios it runs; each must go RED. */
const MUTANT_ARMS = {
  'ik-now-is-next': ['background'],
  'ik-cut-is-error': ['cut'],
  'ik-cut-drops-the-turn': ['cutSlow'],
  'ik-takes-theirs': ['theirs'],
  'ik-no-take-back': ['joined'],
  'ik-resend-gone': ['gone'],
  'ik-empty-noop': ['empty'],
  'ik-agent-allowed': ['humanOnly'],
  'ik-every-send-now': ['humanOnly'],
  'ik-escape-drops': ['escape'],
  'ik-escape-goes-on': ['escapeAlone'],
};

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  const proof = process.argv.includes('--proof');
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1].split(',') : null;
  ensureBuilt(repo);
  let bad = 0;
  const arm = async (label, mutant, scenarios, wantRed) => {
    const res = await runInflightKeysArm({ repo, arm: label, mutant, scenarios, timeoutMs: 240_000 });
    const r = res.inflightKeys;
    if (res.void || res.error || !r || r.error) {
      bad++;
      console.log(`${label}: BROKEN ${res.error ?? r?.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`);
      return;
    }
    for (const name of scenarios) {
      const got = r.scenarios[name] ?? { error: 'not run' };
      const pass = !got.error && CLAUSES[name](got) && (name.startsWith('cut') || got.errors.length === 0);
      // A mutant arm must fail on what it OBSERVED: a scenario that broke proves nothing, except a wait for the very thing removed.
      const red = !pass && (!got.error || /to reach the model/.test(got.error));
      const ok = wantRed ? red : pass;
      if (!ok) bad++;
      console.log(`${label} · ${name}: ${pass ? 'PASS' : 'FAIL'} (${ok ? 'expected' : 'UNEXPECTED'})`);
      if (!ok || process.argv.includes('--verbose')) console.log(`  ${JSON.stringify(got)}`);
    }
  };
  await arm('inflight-keys', null, only ?? Object.keys(CLAUSES), false);
  if (proof) for (const [mutant, scenarios] of Object.entries(MUTANT_ARMS)) {
    if (only && !scenarios.some((s) => only.includes(s))) continue;
    await arm(mutant, mutant, scenarios, true);
  }
  console.log(bad ? `inflight-keys: DIRTY (${bad})` : 'inflight-keys: CLEAN');
  process.exit(bad ? 1 : 0);
}
