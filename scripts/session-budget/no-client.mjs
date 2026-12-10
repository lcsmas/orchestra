// No-client rig (#458): REAL parked permission requests and AskUserQuestions (real session path + real `claude` CLI + real keeper
// against the fake API, zero tokens) with NO desktop client attached. Clauses, judged on what the host reported and what the model received:
//   answerable   the phone allows / denies a permission, the owner answers a permission (« oui ») and an AskUserQuestion in the Slack
//                thread, the phone answers an AskUserQuestion, a desktop that attaches later allows — each reaches the member's turn
//   waits        raised with no client, the request stays parked: no tool_result, the tool not run, the turn open (nothing auto-denied)
//   parked       `parkedRequests` names the workspace with none connected, is empty while the phone / Slack / the desktop is attached
//   reraised     (arm restart) the host that parked dies; the restarted host sees the record, a client attaches, the SAME request is
//                parked again and the phone's answer reaches the member's turn
// `--proof` adds the must-FAIL mutant arms (each must fail exactly its clause).
//   node scripts/session-budget/no-client.mjs [--proof] [--verbose]
import path from 'node:path';
import { runNoClientArm, ensureBuilt } from './harness.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const proof = process.argv.includes('--proof');
const has = (t, ...xs) => xs.every((x) => String(t ?? '').includes(x));

export function judgeNoClient(r) {
  const ws = 'ws-no-client';
  return {
    waits: r.stillParked === true && r.clientsAtStart?.length === 0,
    parked: JSON.stringify(r.parkedNone) === JSON.stringify([ws]) && r.parkedWithPhone?.length === 0 && r.clientsWithPhone?.join() === 'phone'
      && r.parkedWithSlack?.length === 0 && r.clientsWithSlack?.join() === 'slack' && JSON.stringify(r.parkedAgain) === JSON.stringify([ws])
      && JSON.stringify(r.parkedBeforeDesktop) === JSON.stringify([ws]) && r.parkedWithDesktop?.length === 0 && r.clientsWithDesktop?.join() === 'desktop',
    answerable: r.phoneAllow?.ok === true && r.ran1 === true && r.phoneAllowTwice?.ok === false
      && r.phoneDeny?.ok === true && r.ran2 === false
      && r.slackColleague?.handled === false && r.slackColleagueLeftParked === true && r.slackPerm?.outcome === 'answered' && r.ran3 === true && has(r.slackPermPost, 'permission')
      && r.slackAsk?.outcome === 'answered' && has(r.askSlackResult, 'dev-1')
      && r.phoneAsk?.ok === true && has(r.askPhoneResult, 'main-2')
      && r.desktopAllow === true && r.ran4 === true,
  };
}

export function judgeRestart(r) {
  return {
    reraised: r.keeperAlive === true && r.sessionAfterRestart === false && r.recordAfterRestart?.join() === 'ws-no-client' && r.raisedBeforeClient === 0
      && r.reraised === true && r.sameRequest === true,
    parked: r.parkedBeforeClient?.join() === 'ws-no-client',
    answerable: r.answer?.ok === true && r.ranR === true && r.replyAfterAnswer === true && (r.recordAfterAnswer ?? []).length === 0,
  };
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  ensureBuilt(repo);
  let bad = 0;
  const arm = async (label, armName, mutant, wantFail) => {
    const res = await runNoClientArm({ repo, arm: armName, mutant, timeoutMs: 150_000 });
    const r = res.noClient;
    if (res.void || res.error || !r || r.error) {
      bad++;
      console.log(`${label}: BROKEN ${res.error ?? r?.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`);
      if (r) console.log(`  ${JSON.stringify(r)}`);
      return;
    }
    const v = armName === 'restart' ? judgeRestart(r) : judgeNoClient(r);
    const failed = Object.entries(v).filter(([, ok]) => !ok).map(([k]) => k);
    const ok = JSON.stringify(failed) === JSON.stringify(wantFail);
    if (!ok) bad++;
    console.log(`${label}: ${failed.length ? `FAIL [${failed.join(', ')}]` : 'PASS'} (${ok ? 'expected' : `UNEXPECTED — wanted ${wantFail.length ? `FAIL [${wantFail.join(', ')}]` : 'PASS'}`})`);
    if (!ok || process.argv.includes('--verbose')) console.log(`  ${JSON.stringify({ ...r, arm: undefined })}`);
  };
  await arm('no-client', 'no-client', null, []);
  await arm('no-client-restart', 'restart', null, []);
  if (proof) {
    // the unfixed behaviours: parked reported with a client attached; no record of a parked request; no re-raise at attach; Slack never offered a permission
    await arm('mutant-parked-always', 'no-client', 'nc-parked-always', ['parked']);
    await arm('mutant-slack-perm-ignored', 'no-client', 'nc-slack-perm-ignored', ['answerable']);
    await arm('mutant-no-reraise', 'restart', 'nc-no-reraise', ['reraised', 'answerable']);
    await arm('mutant-no-record', 'restart', 'nc-no-record', ['reraised', 'parked', 'answerable']);
  }
  console.log(bad ? `no-client: DIRTY (${bad})` : 'no-client: CLEAN');
  process.exit(bad ? 1 : 0);
}
