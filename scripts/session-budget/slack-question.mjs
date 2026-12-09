// Slack-question rig (#818): a REAL parked AskUserQuestion of a fil lié (real session path + real `claude` CLI against the fake API,
// zero tokens), posted by the production bridge into a FAKE Slack thread and answered from the thread / from Orchestra. Clauses, judged
// on what Slack saw and what the model received:
//   posted         each question is posted ONCE in the thread, with its options
//   colleague      a colleague's answer resolves nothing: the question is still parked, the turn has not moved
//   owner          the owner's thread answer resolves it: the model receives THAT option and the turn ends with its normal reply
//   first-wins     answered in the thread first ⇒ Orchestra's later answer is refused, never applied twice
//   orchestra-first answered in Orchestra first ⇒ the owner's later thread answer is ignored (not a demande, not applied)
// `--proof` adds the must-FAIL mutant arms (each must fail exactly its clause).
//   node scripts/session-budget/slack-question.mjs [--proof] [--verbose]
import path from 'node:path';
import { runSlackQuestionArm, ensureBuilt } from './harness.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const proof = process.argv.includes('--proof');

export function judgeSlackQuestion(r) {
  const p1 = r.posted1 ?? [];
  const p2 = r.posted2 ?? [];
  const has = (t, ...xs) => xs.every((x) => String(t ?? '').includes(x));
  return {
    posted: p1.length === 1 && has(p1[0], 'Which branch (1)?', 'main-1', 'dev-1') && p2.length === 1 && has(p2[0], 'Which branch (2)?', 'main-2', 'dev-2'),
    colleague: r.colleague?.outcome === 'not-owner' && r.colleague?.handled === false && r.live1 === 1 && r.liveAfterColleague === 1 && r.turnEndedAfterColleague === false,
    owner: r.owner?.outcome === 'answered' && r.owner?.handled === true && has(r.toolResult1, 'dev-1') && !has(r.toolResult1, 'main-1') && r.replyAfterAsk1 === true,
    'first-wins': r.orchestraAfterSlack?.ok === false && r.toolResultsAfterQ1 === 1,
    'orchestra-first': r.orchestraFirst?.ok === true && r.lateOwner?.outcome === 'already-answered' && r.lateOwner?.handled === true
      && has(r.toolResult2, 'main-2') && !has(r.toolResult2, 'dev-2') && has(r.lateNote, 'déjà reçu une réponse') && r.noExtraRequestAfterLate === true && r.replyAfterAsk2 === true && r.toolResultsAfterQ2 === 2,
  };
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  ensureBuilt(repo);
  let bad = 0;
  const arm = async (label, mutant, wantFail) => {
    const res = await runSlackQuestionArm({ repo, arm: label, mutant, timeoutMs: 120_000 });
    const r = res.slackQuestion;
    if (res.void || res.error || !r || r.error) {
      bad++;
      console.log(`${label}: BROKEN ${res.error ?? r?.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`);
      return;
    }
    const v = judgeSlackQuestion(r);
    const failed = Object.entries(v).filter(([, ok]) => !ok).map(([k]) => k);
    const ok = JSON.stringify(failed) === JSON.stringify(wantFail);
    if (!ok) bad++;
    console.log(`${label}: ${failed.length ? `FAIL [${failed.join(', ')}]` : 'PASS'} (${ok ? 'expected' : `UNEXPECTED — wanted ${wantFail.length ? `FAIL [${wantFail.join(', ')}]` : 'PASS'}`})`);
    if (!ok || process.argv.includes('--verbose')) console.log(`  ${JSON.stringify({ ...r, arm: undefined })}`);
  };
  await arm('slack-question', null, []);
  if (proof) {
    // The pre-fix guards: no owner check ⇒ a colleague's « 1 » answers; a question posted twice; no memory of a settled question ⇒ a late « 2 » is a demande.
    await arm('slack-question-mutant-no-owner', 'slack-q-no-owner', ['colleague', 'owner']);
    await arm('slack-question-mutant-post-twice', 'slack-q-post-twice', ['posted']);
    await arm('slack-question-mutant-no-settled', 'slack-q-no-settled', ['orchestra-first']);
  }
  console.log(bad ? `slack-question: DIRTY (${bad})` : 'slack-question: CLEAN');
  process.exit(bad ? 1 : 0);
}
