import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openerAmong, readBy, takeBackOrder, type Waiting } from './in-flight.ts';

const w = (id: string, handed = true): Waiting => ({ id, uuid: `cli-${id}`, text: id, handed, atOnce: true, msg: null });
const ids = (l: Waiting[]): string[] => l.map((x) => x.id);

test('read = named by a frame AND handed to the CLI, in consumption order', () => {
  const list = [w('a'), w('b'), w('c', false)];
  assert.deepEqual(ids(readBy(list, ['cli-b', 'cli-a', 'cli-c', 'zzz'])), ['b', 'a']);
  assert.deepEqual(ids(readBy(list, [])), []);
});

test('the turn’s opener is the LAST member of a batch, and only when the turn had none', () => {
  const read = [w('a'), w('b')];
  assert.equal(openerAmong(read, false)?.id, 'b');
  assert.equal(openerAmong(read, true), null);
  assert.equal(openerAmong([], false), null);
});

test('take-back order: the handed messages from the last one down to the target', () => {
  const list = [w('a'), w('b'), w('c'), w('d', false)];
  assert.deepEqual(ids(takeBackOrder(list, 'b')), ['c', 'b']);
  assert.deepEqual(ids(takeBackOrder(list, 'd')), []);
  assert.deepEqual(ids(takeBackOrder(list, 'nope')), []);
});
