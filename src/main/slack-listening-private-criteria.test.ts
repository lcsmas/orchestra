// #1082 criteria tests. 1–10 drive the real flow (CLI → hooks socket → host → Slack process → fake Slack → session queue) in
// slack-listening-private.real-host.rig.ts, run here in a child under scripts/.r2-register.mjs; each test below asserts ITS subtest passed.
// 11 pins the must-fail arms' mutants (anchors only: GitHub runs them); 12 reads the map and the fixtures; 13 the manifest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RIG = 'src/main/slack-listening-private.real-host.rig.ts';
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

let whole: { status: number | null; stdout: string; stderr: string } | undefined;
const passed = (n: number): void => {
  whole ??= spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--test', '--test-force-exit', RIG], {
    cwd: ROOT, encoding: 'utf8', timeout: 300_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ORCHESTRA_SESSION_KEY: '', ORCHESTRA_WS_ID: '', ORCHESTRA_SOCK: '' }, // a child `--test` under a runner would inherit NODE_TEST_CONTEXT and print no TAP
  });
  assert.match(whole.stdout, new RegExp(`^ok \\d+ - ${n}\\. `, 'm'), `subtest "${n}." did not pass (rig exit ${whole.status})\n${whole.stdout.slice(-4000)}\n${whole.stderr.slice(-1500)}`);
};

for (const [n, what] of [
  [1, "an écoute covers by default the owner's direct messages with its awaited people; the message says it came from a private conversation"],
  [2, 'a direct message whose author is not awaited is dropped in the Slack process: never sent to the host, stored or logged'],
  [3, 'a message by the owner to a colleague never starts a workspace, wakes an agent or gets a reaction'],
  [4, "the user token is kept in the keyring only, set from the settings and the wizard, never in a log, a setting or the process's environment, and only reads"],
  [5, "nothing is ever posted or reacted to in the owner's conversation with a colleague"],
  [6, "the agent's rules say not to repeat in a thread what was said in private, and to ask the owner instead"],
  [7, 'the catch-up after a disconnection covers these conversations'],
  [8, 'without the token, écoutes still work in channels, and the command and the app say that direct messages are not covered'],
  [9, 'group direct messages are not covered'],
  [10, "must-fail: a non-awaited direct message stored or logged; the owner's message to a colleague starting a workspace; the user token used to post"],
] as const) {
  test(`${n}. ${what}`, () => passed(n));
}

test('11. tested through the real Slack process, the fake Slack and the real host routes; each must-fail arm of the ticket has a mutant that turns a test red', () => {
  passed(10); // control: the arms' test is green on the unmutated tree
  const mutants = read('scripts/slack-bot-mutants.mjs');
  for (const id of ['private-non-awaited-sent', 'private-user-token-posts']) assert.ok(mutants.includes(id), `no mutant ${id}`);
  const r = spawnSync(process.execPath, ['scripts/slack-bot-mutants.mjs', '--check-anchors'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('12. the codebase map describes the private messages, and the fixtures use only invented Slack ids', () => {
  const map = read('docs/codebase-map/slack-bot.md');
  for (const part of ['slack-bot/private.ts', 'ADR 0017', '/slack/awaited', '/slack/dm', 'message.im', 'xoxp-']) assert.ok(map.includes(part), `the map names ${part}`);
  const invented = /^(U0(OWNER01|ALICE01|BOB0001|OTHER001|BOT)|C0CHANNEL1|D0(ALICE001|ALICEBOT|BOB00001|OTHER001|OWNBOT01)|G0GROUP001|T0TEAM)$/;
  for (const [id] of read(RIG).matchAll(/\b[UCDTGW]0[A-Z0-9]{2,}\b/g)) assert.match(id, invented, `${id} is not one of the invented fixture ids`);
});

test("13. the versioned manifest subscribes to the owner's direct-message event, and says to enable it in the Slack app only after the release that contains it", () => {
  const manifest = JSON.parse(read('docs/slack/app-manifest.json')) as { oauth_config: { scopes: { user?: string[] } }; settings: { event_subscriptions: { user_events?: string[] } } };
  assert.deepEqual(manifest.settings.event_subscriptions.user_events, ['message.im']);
  assert.deepEqual([...(manifest.oauth_config.scopes.user ?? [])].sort(), ['im:history', 'im:read']);
  assert.match(read('scripts/slack-bot-wizard.sh'), /UPDATING an existing app: update Orchestra FIRST/);
  assert.match(read('docs/codebase-map/slack-bot.md'), /only AFTER the release/);
});
