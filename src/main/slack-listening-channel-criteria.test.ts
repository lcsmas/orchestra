// #1076 criteria tests. 1–8 drive the real flow (CLI → hooks socket → host → Slack process → fake Slack → session queue): the W
// subtests of slack-listening.real-host.rig.ts, run here in a child; each test below asserts ITS subtest passed. 9 runs the ticket's
// must-fail arms as mutants of a SCRATCH COPY of the sources; 10 reads the map and the fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RIG = 'src/main/slack-listening.real-host.rig.ts';
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

const runRig = (root: string, pattern: string): { status: number | null; stdout: string; stderr: string } =>
  spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--test', '--test-force-exit', `--test-name-pattern=${pattern}`, RIG], {
    cwd: root, encoding: 'utf8', timeout: 300_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ORCHESTRA_SESSION_KEY: '', ORCHESTRA_WS_ID: '', ORCHESTRA_SOCK: '' },
  });

let whole: ReturnType<typeof runRig> | undefined;
const passed = (n: number): void => {
  whole ??= runRig(ROOT, '^W');
  assert.match(whole.stdout, new RegExp(`^ok \\d+ - W${n}\\. `, 'm'), `subtest "W${n}." did not pass (rig exit ${whole.status})\n${whole.stdout.slice(-4000)}\n${whole.stderr.slice(-1500)}`);
};

for (const [n, what] of [
  [1, 'whole-channel listening is explicit; a thread link alone listens to the thread only'],
  [2, 'in a whole-channel écoute an awaited author wakes the agent from the top level and from any thread of that channel'],
  [3, 'opening an écoute in a public channel where the bot is absent makes it join, then listens'],
  [4, 'in a private channel without the bot nothing is recorded and the refusal gives the invitation to type'],
  [5, "an awaited bot's message wakes the agent (« deployment finished »)"],
  [6, 'a person can be added to an open écoute without losing or repeating a message'],
  [7, 'the manifest, its tables and the wizard carry the new permission; a missing permission is reported as such'],
  [8, 'must-fail: a thread écoute woken by the rest of the channel; an écoute recorded although the bot cannot read the place'],
] as const) {
  test(`${n}. ${what}`, () => passed(n));
}

/** The ticket's two must-fail arms, each as the source edit that breaks it. */
const ARMS: [string, string, string, string][] = [
  ['a thread écoute woken by the rest of the channel', 'src/shared/slack-listening.ts', 'return e.threadTs ? m.threadTs === e.threadTs : true;', 'return true;'],
  ['an écoute recorded although the bot cannot read the place', 'src/slack-bot/bot.ts', 'if (!access.ok) return', 'if (false) return'],
];

test('9. through the real Slack process, the fake Slack and the real host routes, each must-fail arm of the ticket turns a test red', () => {
  passed(8); // control: the arms' test is green on the unmutated tree
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoute-channel-mutants-'));
  try {
    fs.cpSync(path.join(ROOT, 'src'), path.join(copy, 'src'), { recursive: true });
    for (const dir of ['scripts', 'docs/slack']) fs.mkdirSync(path.join(copy, dir), { recursive: true });
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts'))) if (f.startsWith('.r2-')) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(copy, 'scripts', f));
    for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(ROOT, f), path.join(copy, f));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'));
    for (const [arm, file, from, to] of ARMS) {
      const src = fs.readFileSync(path.join(copy, file), 'utf8');
      assert.equal(src.split(from).length, 2, `${arm}: the anchor is not exactly once in ${file}`);
      fs.writeFileSync(path.join(copy, file), src.replace(from, to));
      const r = runRig(copy, '^W8\\.');
      assert.match(r.stdout, /^not ok \d+ - W8\. /m, `${arm}: the test stayed green\n${r.stdout.slice(-2500)}\n${r.stderr.slice(-800)}`);
      assert.match(r.stdout, /ERR_ASSERTION|timed out waiting/, `${arm}: red for another reason\n${r.stdout.slice(-2500)}`);
      fs.writeFileSync(path.join(copy, file), src);
    }
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
});

test('10. the codebase map describes the whole-channel écoute, and its fixtures use only invented Slack ids', () => {
  const map = read('docs/codebase-map/slack-bot.md');
  for (const name of ['--whole-channel', 'slack-listening-channel.ts', 'place-access.ts', 'conversations.join', 'slack add']) assert.ok(map.includes(name), `the map names ${name}`);
  const invented = /^(U0(OWNER01|ALICE01|BOB0001|OTHER001|SAM0000\d|DEPLOY01|BOT)|C0(CHANNEL1|PRIVATE1|OTHER001|PUBLIC01|CHAN)|T0TEAM|T0OTHER)$/;
  for (const file of [RIG, 'src/slack-bot/place-access.test.ts']) {
    for (const [id] of read(file).matchAll(/\b[UCTGW]0[A-Z0-9]{2,}\b/g)) assert.match(id, invented, `${file}: ${id} is not one of the invented fixture ids`);
  }
});
