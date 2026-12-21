// #614 — the live FleetPort's mail protocol against the REAL bus (src/main/bus.ts on a real SQLite file) and the REAL `verbCheck` / `verbAck`: the shapes the port parses are the shapes the verbs print, a plain
// `check` never acks (a killed loop re-reads its lot), the ack of the previous pass is what moves the cursor, and a bus `question` is the loop's `ask`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bus from '../main/bus.ts';
import * as busRuns from '../main/bus-runs.ts';
import { withReceipt } from '../main/bus-receipts.ts';
import { verbAck, verbCheck, type BusVerbCtx } from './bus-verbs.ts';
import { createLiveFleet, type Cli } from '../shared/fanout-loop-live-fleet.ts';

const RUN = 'run-live';
function setup(t: { after: (fn: () => void) => void }): { cli: Cli; post: (kind: 'status' | 'question' | 'worker_done', sender: string, body: string) => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-bus-'));
  const db = bus.openBus(path.join(dir, 'bus.sqlite'));
  t.after(() => { try { db.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); });
  const ctx = (out: string[], fails: string[]): BusVerbCtx => ({
    db,
    bus: { send: bus.send, check: bus.check, ack: bus.ack, openGate: bus.openGate, resolveGate: bus.resolveGate, getGate: bus.getGate, sendGateResolutionRewake: bus.sendGateResolutionRewake, openGatesForRecipient: bus.openGatesForRecipient, openGatesForRecipientInRuns: bus.openGatesForRecipientInRuns, getRelatedRunIds: busRuns.getRelatedRunIds, getRun: busRuns.getRun, fencedWrite: bus.fencedWrite, mintCapability: bus.mintCapability, verifyCapability: bus.verifyCapability, rotateCapabilityForRecipient: bus.rotateCapabilityForRecipient, withReceipt, busSwitch: () => false },
    id: { runId: RUN, handle: RUN },
    out: (s) => out.push(s),
    fail: ((m: string) => { fails.push(m); throw new Error(m); }) as BusVerbCtx['fail'],
    generation: null, fencingOn: false,
  });
  const cli: Cli = async (argv) => {
    const args = argv[0] === 'bus' ? argv.slice(1) : argv; // the grammar spelling `bus check` / `bus ack`
    const out: string[] = [], fails: string[] = [];
    try {
      if (args[0] === 'check') verbCheck(ctx(out, fails), { ackPrevious: false, markdown: false, limit: Number(args[args.indexOf('--limit') + 1]) });
      else if (args[0] === 'ack') verbAck(ctx(out, fails), args[1]);
      else return { code: 1, stdout: '', stderr: `unsupported ${args.join(' ')}` };
      return { code: 0, stdout: out.join(''), stderr: '' };
    } catch (e) { return { code: 1, stdout: '', stderr: fails[0] ?? String(e) }; }
  };
  return { cli, post: (kind, sender, body) => { bus.send(db, { runId: RUN, sender, recipient: RUN, kind, body }); } };
}
const fleetOn = (cli: Cli) => createLiveFleet({ run: RUN, caller: RUN, cli, host: async () => ({ ok: true, live: [] }), readState: () => null });

test('real bus: a question arrives as `ask`, in order; mail() alone never consumes; ack of the last message closes the lot', async (t) => {
  const b = setup(t);
  const f = await fleetOn(b.cli);
  b.post('question', 'ws-a', 'NO SAFE OPTION: the spec contradicts itself');
  b.post('status', 'ws-b', 'nominated');
  const m1 = await f.mail();
  assert.deepEqual(m1.map((m) => [m.kind, m.sender, m.body]), [['ask', 'ws-a', 'NO SAFE OPTION: the spec contradicts itself'], ['status', 'ws-b', 'nominated']]);
  assert.ok(m1[0].seq < m1[1].seq);
  assert.deepEqual((await f.mail()).map((m) => m.seq), m1.map((m) => m.seq), 'not acked: the same lot again');
  await f.ack(m1[1].seq);
  assert.deepEqual(await f.mail(), [], 'acked: nothing new');
});

test('real bus (review 614 MAJOR-1): a message whose handling FAILED is read again — an ack below the lot\'s last message acks nothing', async (t) => {
  const b = setup(t);
  const f = await fleetOn(b.cli);
  b.post('question', 'ws-a', 'which name?');
  const m = await f.mail();
  assert.equal(m.length, 1); // the loop\'s `send` throws here: it acks nothing past the failed message
  await f.ack(m[0].seq - 1);
  assert.deepEqual((await f.mail()).map((x) => x.body), ['which name?'], 'still there on the next pass');
});

test('real bus (review 614 MAJOR): after a PARTIAL ack the covered messages are never handed out again while the rest of the lot replays', async (t) => {
  const b = setup(t);
  const f = await fleetOn(b.cli);
  b.post('question', 'ws-a', 'first');
  b.post('question', 'ws-a', 'second');
  const m = await f.mail();
  assert.equal(m.length, 2);
  await f.ack(m[0].seq); // the first was answered, the second FAILED
  assert.deepEqual((await f.mail()).map((x) => x.body), ['second'], 'only the failed one comes back');
  assert.deepEqual((await f.mail()).map((x) => x.body), ['second'], 'and keeps coming back until handled');
  await f.ack(m[1].seq);
  assert.deepEqual(await f.mail(), []);
});

test('real bus: a loop killed after reading the lot reads it AGAIN (never lost); an acked one is not replayed', async (t) => {
  const b = setup(t);
  b.post('question', 'ws-a', 'which name?');
  const first = await fleetOn(b.cli);
  assert.equal((await first.mail()).length, 1);
  // killed here: no ack. A new loop on the same bus:
  const second = await fleetOn(b.cli);
  const m = await second.mail();
  assert.deepEqual(m.map((x) => x.body), ['which name?'], 'replayed');
  await second.ack(m[0].seq);
  const third = await fleetOn(b.cli);
  assert.deepEqual(await third.mail(), [], 'acked: gone');
});

test('real bus: MUST-FAIL control — a reader that acks on read (`check` then `ack` at once) loses the lot of a loop killed mid-pass', async (t) => {
  const b = setup(t);
  b.post('question', 'ws-a', 'which name?');
  const raw = JSON.parse((await b.cli(['bus', 'check', '--limit', '10'])).stdout) as { lot: number };
  await b.cli(['bus', 'ack', String(raw.lot)]); // the broken protocol: ack before the work is done
  const after = await fleetOn(b.cli); // the restarted loop
  assert.deepEqual(await after.mail(), [], 'the question is gone — exactly what the live port must not do');
});

// #823 — the wake signal over the REAL bus: only mail the coordinator's own `check` would show moves it; the loop's own orders and other readers' mail never do; reading (`check`) and acking change nothing
test('real bus (#823): the wake signal moves for mail addressed to the coordinator and for a broadcast of a member — never for the loop\'s own sends, another reader\'s mail, or a check / ack', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-bus-seq-'));
  const db = bus.openBus(path.join(dir, 'bus.sqlite'));
  t.after(() => { try { db.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); });
  const { mailSeqReader } = await import('./fanout-mail-seq.ts');
  const seq = mailSeqReader(db, bus.ownRunRecipientSql(), RUN, RUN);
  const send = (sender: string, recipient: string | null, kind: 'status' | 'question' = 'status'): void => { bus.send(db, { runId: RUN, sender, recipient, kind, body: 'x' }); };
  const base = seq();
  send(RUN, 'ws-a');                       // the loop's own order to a member
  send('ws-a', 'ws-b');                    // member to member
  send(RUN, null);                         // the loop's own broadcast
  assert.equal(seq(), base, 'nothing the coordinator would not read moves the signal');
  send('ws-a', RUN, 'question');           // a member asks the coordinator
  const s1 = seq();
  assert.ok(s1 > base, 'mail to the coordinator moves it');
  send('ws-b', null);                      // a member's broadcast (the coordinator reads it too)
  assert.ok(seq() > s1, 'a broadcast of a member moves it');
  const lot = bus.check(db, RUN, RUN, 100);
  const top = seq();
  bus.ack(db, RUN, RUN, lot.delivery!.id);
  assert.equal(seq(), top, 'check + ack do not move it');
});
