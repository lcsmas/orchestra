// #976 — the bundled skill text, the loop's help and the docs name `boucle-<object>` for a no-agent spawn; a grep gate finds no `ops-<object>` advice for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FANOUT_RUN_SKILL } from './fanout-run-skill.ts';
import { LOOP_USAGE } from '../cli/fanout-loop-help.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const doc = (p: string): string => fs.readFileSync(path.join(root, p), 'utf8');

test('the orchestra-fanout-run skill teaches `--no-agent --name boucle-<object>` and never an ops- name for it', () => {
  assert.match(FANOUT_RUN_SKILL, /workspace spawn --no-agent --name boucle-<object> /);
  assert.doesNotMatch(FANOUT_RUN_SKILL, /--name ops-/);
  assert.doesNotMatch(FANOUT_RUN_SKILL, /ops-slack-bot/);
});

test('`fanout loop-help` says where the Boucle runs: boucle-<object>', () => {
  assert.match(LOOP_USAGE, /--no-agent --name boucle-<object> --run-command/);
  assert.doesNotMatch(LOOP_USAGE, /--name ops-/);
});

test('docs/codebase-map names boucle-<object> for the no-agent spawn (workspaces, hooks-cli-socket, git)', () => {
  for (const f of ['docs/codebase-map/workspaces.md', 'docs/codebase-map/hooks-cli-socket.md', 'docs/codebase-map/git.md']) assert.match(doc(f), /boucle-<object>/, f);
});

test('grep gate: no `ops-<object>` advice for a --no-agent spawn in the tree; its self-test has a failing arm per shape', async () => {
  // @ts-expect-error — plain .mjs script, no types
  const gate = await import('../../scripts/check-boucle-naming.mjs');
  assert.deepEqual(gate.check(root), []);
  const st = gate.selfTest();
  assert.equal(st.ok, true);
  assert.ok(st.shell > 0 && st.argv > 0 && st.multi > 0 && st.advice > 0, 'the gate can say DIRTY on every shape');
});
