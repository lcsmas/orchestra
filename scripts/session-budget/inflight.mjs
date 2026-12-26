// In-flight history rig (#1213): the two clauses that need a live CLI, over the captured transcript
// (src/shared/fixtures/inflight-transcript.jsonl), real keeper + real `claude` against the fake API (zero tokens).
//   rewind   — criterion 5: `sdkRewind` of the opening message removes that turn's in-flight messages from the live view, from a
//              reopened one, and from what the model gets next;
//   recovery — criterion 6: after a crash, the watchdog's `recycleSession` re-sends each unread prompt exactly once, a read one
//              (user line, `queued_command`, merged line) never.
// `--proof` adds the must-FAIL mutant arms.
//   node scripts/session-budget/inflight.mjs [--proof] [--verbose]
import path from 'node:path';
import { runInflightArm, ensureBuilt } from './harness.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const proof = process.argv.includes('--proof');

const heads = (rows) => JSON.stringify((rows ?? []).map((t) => t.split(' ')[0]));
const LATER = ['IN-FLIGHT-ONE', 'IN-FLIGHT-TWO', 'IN-FLIGHT-THREE', 'TOO-LATE', 'MERGED-ONE', 'MERGED-TWO', 'MERGED-THREE'];

export function judge(r) {
  if (r.scenario === 'rewind') {
    const had = LATER.every((h) => r.before?.some((t) => t.startsWith(h)));
    return {
      live: had && heads(r.live) === heads(['OPENING-0']),
      reopened: had && heads(r.reopened) === heads(['OPENING-0']) && heads(r.reopenedAfterSend) === heads(['OPENING-0', 'PROMPT-NEW']),
      model: !!(r.model?.kept && r.model.dropped && r.model.hasNew),
    };
  }
  const sorted = (rows) => JSON.stringify([...(rows ?? [])].sort());
  return {
    'sent-again': r.unread?.length === 2 && sorted(r.resent) === sorted(r.unread),
    received: r.unread?.length === 2 && sorted(r.received) === sorted(r.unread),
  };
}

ensureBuilt(repo);
let bad = 0;
async function arm(scenario, label, mutant, wantFail) {
  const res = await runInflightArm({ repo, arm: label, scenario, mutant, timeoutMs: 120_000 });
  const r = res.inflight;
  if (res.void || res.error || !r || r.error) {
    bad++;
    console.log(`${label}: BROKEN ${res.error ?? r?.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`);
    return;
  }
  const failed = Object.entries(judge(r)).filter(([, ok]) => !ok).map(([k]) => k);
  const ok = JSON.stringify(failed) === JSON.stringify(wantFail);
  if (!ok) bad++;
  console.log(`${label}: ${failed.length ? `FAIL [${failed.join(', ')}]` : 'PASS'} (${ok ? 'expected' : `UNEXPECTED — wanted ${wantFail.length ? `FAIL [${wantFail.join(', ')}]` : 'PASS'}`})`);
  if (!ok || process.argv.includes('--verbose')) console.log(`  ${JSON.stringify(r)}`);
}

await arm('rewind', 'rewind', null, []);
await arm('recovery', 'recovery', null, []);
await arm('recovery-long', 'recovery-long', null, []);
if (proof) {
  await arm('rewind', 'rewind-mutant-history-ignores-attachments', 'inflight-history-ignores-attachments', ['live', 'reopened']);
  // Past the history's tail, only the whole-file lookup knows an in-flight message was read.
  await arm('recovery-long', 'recovery-long-mutant-disk-ignores-attachments', 'inflight-disk-ignores-attachments', ['sent-again', 'received']);
  await arm('recovery-long', 'recovery-long-mutant-tail-only', 'inflight-recovery-tail-only', ['sent-again', 'received']);
}
console.log(bad ? `inflight: DIRTY (${bad})` : 'inflight: CLEAN');
process.exit(bad ? 1 : 0);
