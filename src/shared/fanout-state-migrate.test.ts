// #723 — the state of a run written before the plan became an object (version 1: interfaces as TEXT, `read` as a regexp, emitters as strings, `plan-refused-twice`) is converted at load, rewritten as version 2, said ONCE — and nothing reads prose after that.
// Mutants: scripts/e2e-fanout-plan.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATE_VERSION, newState, parseState, readState, stateFile, updateState, applyTicketPatch, FanoutStateError, type FanoutState } from './fanout-state.ts';
import { legacyEmitter, legacyEntries, legacyRead, migrateStateV1 } from './fanout-state-migrate.ts';

const NOW = '2026-11-25T10:00:00.000Z';
const tmp = (t: { after: (fn: () => void) => void }): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'state-migrate-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

const V1_TEXT = "`orders.status` — kind: column; shape: enum('open'|'shipped'); where: src/orders/order.ts\n`OrderCreated` — kind: event; shape: { orderId: string }; where: new src/orders/events.ts\nThe rest is up to you.";
const V1_TEXT_OLD = '`orders.status` — kind: column; shape: string; where: src/orders/order.ts:12';
/** A state exactly as v0.5.403 wrote it: built with today's code, then put back in the version-1 form. */
function v1Raw(): Record<string, unknown> {
  let s = newState('r1', { now: NOW, switches: { seatRecords: 'on' } });
  for (const id of ['A', 'B']) s = applyTicketPatch(s, id, { spec: `ledger ${id}` }, NOW);
  const raw = JSON.parse(JSON.stringify(s)) as Record<string, any>;
  raw.version = 1;
  raw.plan = { tickets: ['A', 'B'], declaredAt: NOW };
  raw.tickets.A.iface = { version: 2, text: V1_TEXT, history: [{ version: 1, text: V1_TEXT_OLD, reason: 'the status moved', at: NOW }] };
  raw.tickets.A.depsDeclared = true; raw.tickets.B.depsDeclared = true; raw.tickets.B.dependsOn = ['A'];
  raw.contracts = [{ id: 'c1', owner: 'A', must: 'every path that sets the status dispatches OrderCreated', consumers: ['B'], trigger: { kind: 'event', name: 'OrderCreated', emitters: ['src/orders/service.ts:12-14', 'new src/orders/events.ts'], read: 'OrderCreated|order_created' }, scope: 'orders' }, { id: 'c2', owner: 'A', must: 'the status is read as a state', consumers: ['B'], trigger: { kind: 'state', name: 'orders.status', read: '\\bOrderState\\.[A-Z]+' } }];
  raw.planRefusal = { at: NOW, code: 'plan-refused-twice', detail: 'refused after 4 submissions — [plan-interface-no-where] …' };
  return raw;
}

test('migration: a version-1 state is converted — interfaces to entries (history too), read to symbols, emitters to {path, line}, the refusal to plan-refused-final', () => {
  const s = parseState(v1Raw());
  assert.equal(s.version, STATE_VERSION);
  assert.equal(STATE_VERSION, 2);
  assert.deepEqual(s.tickets.A.iface, {
    version: 2,
    entries: [
      { name: 'orders.status', kind: 'column', shape: "enum('open'|'shipped')", where: { path: 'src/orders/order.ts', new: false } },
      { name: 'OrderCreated', kind: 'event', shape: '{ orderId: string }', where: { path: 'src/orders/events.ts', new: true } },
    ],
    history: [{ version: 1, entries: [{ name: 'orders.status', kind: 'column', shape: 'string', where: { path: 'src/orders/order.ts', new: false } }], reason: 'the status moved', at: NOW }],
  });
  assert.deepEqual(s.contracts![0].trigger, { kind: 'event', name: 'OrderCreated', emitters: [{ path: 'src/orders/service.ts', line: 12 }], read: ['OrderCreated', 'order_created'] });
  assert.equal(s.contracts![1].trigger.kind === 'state' && s.contracts![1].trigger.read, undefined, 'a real regexp is no symbol list: the check is dropped, said in a note');
  assert.equal(s.planRefusal?.code, 'plan-refused-final');
  assert.equal(s.planRefusal?.detail, 'refused after 4 submissions — [plan-interface-no-where] …', 'the detail is history: untouched');
  assert.equal(JSON.stringify(s).includes('"text"'), false, 'no prose is left in the state');
});

test('migration: the notes say what was converted, dropped or kept as documentary text', () => {
  const { notes } = migrateStateV1(v1Raw());
  assert.ok(notes.includes('A: interface v2 → 2 entries'), notes.join('\n'));
  assert.ok(notes.some((n) => /contract c1: trigger\.read \/OrderCreated\|order_created\/ → 2 symbol\(s\)/.test(n)));
  assert.ok(notes.some((n) => /contract c1: 1 emitter\(s\) with no \{path, line\} form \(new <path>\) dropped/.test(n)));
  assert.ok(notes.some((n) => /contract c2: trigger\.read .* is a real regexp, not a list of symbols — dropped/.test(n)));
  assert.ok(notes.includes('planRefusal plan-refused-twice → plan-refused-final'));
});

test('migration: a version-2 document is not touched (nothing to convert, the same object content)', () => {
  const v2 = parseState(v1Raw());
  const again = parseState(JSON.parse(JSON.stringify(v2)));
  assert.deepEqual(again, v2);
});

test('readState: a version-1 FILE is converted at load AND rewritten as version 2 (said once on stderr), a second read is silent and changes nothing', (t) => {
  const home = tmp(t);
  const file = stateFile(home, 'r1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(v1Raw(), null, 2));
  const said: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (c: string | Uint8Array): boolean => { said.push(String(c)); return true; };
  let s: FanoutState | null;
  try { s = readState(file); } finally { (process.stderr as { write: unknown }).write = write; }
  assert.equal(s!.version, 2);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; tickets: { A: { iface: { entries: unknown[]; text?: string } } }; planRefusal: { code: string } };
  assert.equal(onDisk.version, 2, 'the file is rewritten');
  assert.equal(onDisk.tickets.A.iface.entries.length, 2);
  assert.equal('text' in onDisk.tickets.A.iface, false);
  assert.equal(onDisk.planRefusal.code, 'plan-refused-final');
  assert.equal(said.filter((l) => l.startsWith('[state-migrated]')).length, 1, said.join(''));
  assert.match(said.join(''), /\[state-migrated\] .*state\.json: version 1 → 2 \(.*A: interface v2 → 2 entries/);
  const before = fs.readFileSync(file, 'utf8');
  (process.stderr as { write: unknown }).write = (c: string | Uint8Array): boolean => { said.push(String(c)); return true; };
  try { readState(file); } finally { (process.stderr as { write: unknown }).write = write; }
  assert.equal(said.filter((l) => l.startsWith('[state-migrated]')).length, 1, 'said once');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'a current file is never rewritten by a read');
  fs.writeFileSync(file, JSON.stringify(v1Raw(), null, 2)); // the same file is a version-1 file again (restored from a backup): converted again, but ONE line per file and process
  (process.stderr as { write: unknown }).write = (c: string | Uint8Array): boolean => { said.push(String(c)); return true; };
  try { readState(file); } finally { (process.stderr as { write: unknown }).write = write; }
  assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number }).version, 2, 'converted again');
  assert.equal(said.filter((l) => l.startsWith('[state-migrated]')).length, 1, 'said once per file and process');
});

test('updateState: a version-1 file is rewritten BEFORE the mutation (a reader inside it sees version 2) and the mutation lands on the converted state', (t) => {
  const home = tmp(t);
  const file = stateFile(home, 'r1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(v1Raw(), null, 2));
  let seenInside = 0;
  const next = updateState(file, (cur) => { seenInside = (JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number }).version; return { ...cur!, updatedAt: '2026-11-26T00:00:00.000Z' }; });
  assert.equal(seenInside, 2);
  assert.equal(next.version, 2);
  assert.equal(readState(file)!.tickets.A.iface!.entries[0].name, 'orders.status');
});

test('a state that stays prose is refused by the strict reader: version 2 with a text interface, an unknown key, a regexp read, a string emitter', () => {
  const ok = JSON.parse(JSON.stringify(parseState(v1Raw()))) as Record<string, any>;
  const bad = (f: (j: Record<string, any>) => void, re: RegExp): void => { const j = JSON.parse(JSON.stringify(ok)); f(j); assert.throws(() => parseState(j), re); };
  bad((j) => { delete j.tickets.A.iface.entries; j.tickets.A.iface.text = 'x'; }, /unknown|entries/i);
  bad((j) => { j.tickets.A.iface.entries[0].note = 'x'; }, /unknown key "note"/);
  bad((j) => { j.contracts[0].trigger.read = 'A|B'; }, /trigger/);
  bad((j) => { j.contracts[0].trigger.emitters = ['src/a.ts:1']; }, /trigger/);
  bad((j) => { j.planRefusal.code = 'plan-refused-twice'; }, /plan-refused-final/);
});

test('legacyEntries: a line holding a name converts when its kind, shape and where are readable; text that does not convert whole is kept as ONE documentary entry', () => {
  assert.deepEqual(legacyEntries(V1_TEXT).entries.map((e) => [e.name, e.kind, e.where.path, e.where.new]), [['orders.status', 'column', 'src/orders/order.ts', false], ['OrderCreated', 'event', 'src/orders/events.ts', true]]);
  assert.equal(legacyEntries(V1_TEXT_OLD).entries[0].where.path, 'src/orders/order.ts', 'a :line suffix is not part of the path');
  for (const free of ['table t(id, name)', 'query q { x }\n', '`a.b` — kind: widget; shape: string; where: src/a.ts', '`a.b` — kind: column; shape: string', `${V1_TEXT_OLD}\n\`c.d\` — kind: column; shape: string; where: a sentence about it`]) {
    const r = legacyEntries(free);
    assert.equal(r.documentary, true, free);
    assert.deepEqual(r.entries.map((e) => e.name), ['legacy-interface'], free);
    assert.ok(r.entries[0].shape.length >= 2);
  }
});

test('legacyRead: an alternation of literal symbols becomes the list; real regexp syntax is not guessed', () => {
  assert.deepEqual(legacyRead('ReturnedToSender|returned_to_sender'), ['ReturnedToSender', 'returned_to_sender']);
  assert.deepEqual(legacyRead('ParcelState\\.ReturnedToSender'), ['ParcelState.ReturnedToSender']);
  assert.deepEqual(legacyRead('\\bfoo\\b'), ['foo']);
  assert.deepEqual(legacyRead('a|a'), ['a']);
  for (const re of ['(a|b)', 'a.*b', 'a+', '[ab]', '^a', 'a b', 'a||b', '']) assert.equal(legacyRead(re), null, re);
});

test('legacyEmitter: path:line (or a range) becomes {path, line}; `new <path>` and anything else has no form', () => {
  assert.deepEqual(legacyEmitter('src/a.ts:12'), { path: 'src/a.ts', line: 12 });
  assert.deepEqual(legacyEmitter('src/a.ts:12-30'), { path: 'src/a.ts', line: 12 });
  for (const x of ['new src/a.ts', 'src/a.ts', 'src/a.ts:0', 7, null]) assert.equal(legacyEmitter(x), null, String(x));
});

test('a version-1 state with an interface that cannot be converted still LOADS (documentary entry, said in the notes) — it never bricks the run', () => {
  const raw = v1Raw() as Record<string, any>;
  raw.tickets.A.iface = { version: 1, text: 'table t(id, name)', history: [] };
  const s = parseState(raw);
  assert.equal(s.tickets.A.iface!.entries[0].name, 'legacy-interface');
  assert.ok(migrateStateV1(raw).notes.some((n) => /A: interface v1 is free text with no readable entry/.test(n)));
  assert.throws(() => parseState({ ...raw, version: 3 }), FanoutStateError);
});
