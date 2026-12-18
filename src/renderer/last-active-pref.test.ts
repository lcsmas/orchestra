import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAST_ACTIVE_KEY, pickInitialActive, readLastActive, writeLastActive } from './last-active-pref.ts';

const ws = [{ id: 'a' }, { id: 'b' }, { id: 'c', archived: true }];

test('pickInitialActive reopens the saved workspace', () => {
  assert.equal(pickInitialActive(ws, 'b'), 'b');
});

test('pickInitialActive falls back to the first non-archived row when the saved one is gone, archived or absent', () => {
  assert.equal(pickInitialActive(ws, 'zzz'), 'a');
  assert.equal(pickInitialActive(ws, 'c'), 'a');
  assert.equal(pickInitialActive(ws, null), 'a');
  assert.equal(pickInitialActive([{ id: 'x', archived: true }, { id: 'y' }], null), 'y');
});

test('pickInitialActive returns null when nothing is selectable', () => {
  assert.equal(pickInitialActive([{ id: 'c', archived: true }], 'c'), null);
  assert.equal(pickInitialActive([], 'a'), null);
});

test('read/write round-trip through the storage, and survive a throwing one', () => {
  const m = new Map<string, string>();
  const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  assert.equal(readLastActive(storage), null);
  writeLastActive('b', storage);
  assert.equal(m.get(LAST_ACTIVE_KEY), 'b');
  assert.equal(readLastActive(storage), 'b');
  const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('quota'); } };
  assert.equal(readLastActive(broken), null);
  assert.doesNotThrow(() => writeLastActive('b', broken));
});
