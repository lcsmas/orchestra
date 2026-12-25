// #1135 criteria tests. 1, 2, 4–11 and 13 drive the real flow (composer handler → session queue → judge host → a judge process on the workspace's account
// → store → CLI) in human-waits.real-host.rig.ts, run here in a child under scripts/.r2-register.mjs; each test asserts ITS subtests passed. 12 reads the
// glossary. 3 and 14 (the section on screen) are scripts/e2e-human-waits.sh, against the built app (`pnpm run test:human-waits`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RIG = 'src/main/human-waits.real-host.rig.ts';

let whole: ReturnType<typeof spawnSync<string>> | undefined;
const passed = (name: string): void => {
  whole ??= spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--test', '--test-force-exit', RIG], {
    cwd: ROOT, encoding: 'utf8', timeout: 300_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ORCHESTRA_SESSION_KEY: '', ORCHESTRA_WS_ID: '', ORCHESTRA_SOCK: '' }, // a child `--test` under a runner would inherit NODE_TEST_CONTEXT and print no TAP
  });
  assert.match(whole.stdout, new RegExp(`^ok \\d+ - ${name}\\. `, 'm'), `subtest "${name}." did not pass (rig exit ${whole.status})\n${whole.stdout.slice(-4000)}\n${whole.stderr.slice(-1500)}`);
};

for (const [n, subtests, what] of [
  [1, ['1', '7d'], 'a turn that ends on a question, a validation request or a human-only action opens one row with the line, the workspace and the age'],
  [2, ['2'], 'a « terminé » verdict opens nothing; an unsure « attend » is kept as not sure'],
  [4, ['4', '4b', '4c', '4d', '4e', '7c'], 'the wait stays after reading, and goes after the human’s answer or « rien à faire »'],
  [5, ['5'], 'the waits survive a host restart, and a workspace in wait can still hibernate'],
  [6, ['6', '6b', '6c'], 'a turn the human did not start is judged with the open line: « terminé » closes, « attend » keeps the age'],
  [7, ['7 / 13', '7b'], 'a verdict arriving after the human wrote again, or after a newer turn began, is dropped'],
  [8, ['8 / 13'], 'the judge runs on the agent’s own account, with no tools, and treats both messages as data'],
  [9, ['9'], 'a failed or timed-out call leaves the turn finished, with one log line, and delays nothing'],
  [10, ['10 / 13'], 'an agent with a live parent is never judged; an excluded workspace is never judged and its messages reach no model'],
  [11, ['11a', '11b'], 'judging is off by default, and the setting and the exclusion exist in the CLI'],
  [13, ['10 / 13', '7 / 13', '8 / 13'], 'must fail: an excluded workspace judged; a late verdict reopening an answered wait; a call on another account'],
] as const) {
  test(`${n}. ${what}`, () => subtests.forEach((s) => passed(s)));
}

test('12. the glossary defines « Waiting » and « Unread » as the spec gives them', () => {
  const glossary = fs.readFileSync(path.join(ROOT, 'GLOSSARY.md'), 'utf8');
  const entry = (name: string): string => glossary.split(`**${name}**`)[1]?.split('\n\n')[0].replace(/\s+/g, ' ') ?? '';
  assert.match(entry('Waiting'), /A workspace whose agent cannot go on without the human — a question, a validation or an action only the human can do — however it asks/);
  assert.match(entry('Waiting'), /An optional offer after finished work is not one\. Reading it does not end it: the human's answer, the agent going on without needing it, or « rien à faire » does\./);
  assert.match(entry('Unread'), /A workspace whose turn finished while the human was not looking — the bell\. Looking at the conversation clears it, and never ends a \*\*waiting\*\*\./);
});
