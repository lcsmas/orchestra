// « + New » on a Remote machine: the choices the window makes, and that the window and the app are wired to them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { newTarget, typedRepoKey } from '../shared/machines.ts';

const read = (p: string): string => fs.readFileSync(path.join(import.meta.dirname, '..', p), 'utf8');

test('a machine that is not reachable is never the target; nothing picked is the Local one', () => {
  const machines = [{ name: 'vps', state: 'up' as const }, { name: 'off', state: 'down' as const }];
  assert.equal(newTarget(machines, 'vps'), 'vps');
  assert.equal(newTarget(machines, 'off'), '');
  assert.equal(newTarget(machines, 'gone'), '');
  assert.equal(newTarget(machines, ''), '');
});

test('a typed path becomes that machine’s key; a relative one, which would read as local, is refused', () => {
  assert.deepEqual(typedRepoKey('vps', '/srv/r'), { key: 'vps:/srv/r' });
  assert.ok('problem' in typedRepoKey('vps', 'srv/r'));
  assert.ok('problem' in typedRepoKey('vps', './r'));
});

test('wiring: each « + New » item follows the picker, which is forgotten when the menu closes', () => {
  const side = read('renderer/components/Sidebar.tsx');
  assert.match(side, /const target = newTarget\(machines, pickedMachine\) \|\| undefined;/);
  assert.match(side, /if \(target\) void addRemoteRepo\(target\);\s*else onNewFromRepo\(\);/, '« Workspace »');
  assert.match(side, /onNewScratch\(false, target\);/);
  assert.match(side, /onNewScratch\(true, target\);/);
  assert.match(side, /if \(!newMenuOpen\) setPickedMachine\(''\);/);
});

test('wiring: the store and the app send it to that machine, never to the local host', () => {
  const store = read('renderer/store.ts');
  assert.match(store, /const typed = typedRepoKey\(machine, dir\);[\s\S]{0,200}await window\.orchestra\.addRepo\(typed\.key\);/);
  assert.match(store, /machine \? window\.orchestra\.createScratchOnMachine\(machine, delegates\) : window\.orchestra\.createScratchWorkspace\(delegates\)/);
  assert.match(read('main/index.ts'), /ipcMain\.handle\('machines:createScratch', \(_e, machine: string, delegates\?: boolean\) => fleet\.onMachine\(machine, 'createScratchWorkspace', \[delegates\]\)\);/);
});
