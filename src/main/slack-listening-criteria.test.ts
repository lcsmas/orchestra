// #1075 criteria tests. 1–10 drive the real flow (CLI → hooks socket → host → Slack process → fake Slack → session queue) in
// slack-listening.real-host.rig.ts, run here in a child under scripts/.r2-register.mjs; each test below asserts ITS subtest passed.
// 11 runs the ticket's must-fail arms as mutants of a SCRATCH COPY of the sources; 12 reads the map and the fixtures.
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

const runRig = (root: string, ...extra: string[]): { status: number | null; stdout: string; stderr: string } =>
  spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--test', '--test-force-exit', ...extra, RIG], {
    cwd: root, encoding: 'utf8', timeout: 300_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ORCHESTRA_SESSION_KEY: '', ORCHESTRA_WS_ID: '', ORCHESTRA_SOCK: '' }, // a child `--test` under a runner would inherit NODE_TEST_CONTEXT and print no TAP
  });

let whole: ReturnType<typeof runRig> | undefined;
const passed = (n: number): void => {
  whole ??= runRig(ROOT, '--test-name-pattern=^\\d');
  assert.match(whole.stdout, new RegExp(`^ok \\d+ - ${n}\\. `, 'm'), `subtest "${n}." did not pass (rig exit ${whole.status})\n${whole.stdout.slice(-4000)}\n${whole.stderr.slice(-1500)}`);
};

for (const [n, what] of [
  [1, 'open, list and close are commands of the slack noun; the caller is resolved by the host; the feature report counts an opening and a failed wake'],
  [2, 'awaited people by Slack id or name; an unknown or ambiguous name is refused with the candidates; nobody awaited is refused'],
  [3, "an awaited person's message starts a host turn with author, place, time and text, fenced as context; never the human's origin"],
  [4, 'a message by anyone else, the owner or the bot wakes nothing and gets no eyes'],
  [5, 'a message received during a turn is delivered on the next one; a redelivery wakes once'],
  [6, 'the écoute stays open after a message; persisted by the host; closed on archive or delete'],
  [7, 'two workspaces on one thread are both woken; a workspace may listen to its own fil lié'],
  [8, 'nothing is posted at the end of a turn started by an écoute'],
  [9, 'opening is refused with the reason when the bot slack is off, disconnected or not in the channel'],
  [10, "a non-awaited author, a closed écoute and a redelivery wake nothing; a colleague's message is not a demande"],
  [13, "(#1078) a turn the CLI starts itself neither hands the next turn over nor posts; only the owner's demande is answered"],
  [14, '(#1078) Escape or a Pause that cancels the prompt waiting behind a CLI-started turn ends its turn; the next one runs'],
] as const) {
  test(`${n}. ${what}`, () => passed(n));
}

const OWNER_CHECK_CORE = "if (event.user !== ownerUserId) return { kind: 'ignore', reason: 'not-owner' };";
const OWNER_CHECK_MAIN = "if (body.user !== s.slackUserId) return { ok: false, error: 'not-owner' };";

/** The ticket's four must-fail arms, each as the source edit that breaks it. */
const ARMS: [string, [string, string, string][]][] = [
  ['a non-awaited author wakes', [['src/shared/slack-listening.ts', 'inPlace(message, e) && e.awaited.some((a) => a.id === message.user || a.id === message.botId) &&', 'inPlace(message, e) &&']]],
  ['a closed écoute wakes', [['src/main/slack-listening.ts', 'save(next);\n  return true;', 'return true;']]],
  [
    'a message wakes twice',
    [
      ['src/shared/slack-listening.ts', '&& !(floor && compareTs(message.ts, floor) <= 0);', ';'],
      ['src/main/slack-listening-turn.ts', 'share.messages.filter((m) => !(floorOf(m) && compareTs(m.ts, floorOf(m)!) <= 0))', 'share.messages.filter(() => true)'],
      ['src/main/slack-listening-turn.ts', '!accepted.has(keyOf(ecoute, m)) && !claimed.has(keyOf(ecoute, m))', 'true'],
    ],
  ],
  [
    "a colleague's message is handled as a demande slack",
    [
      ['src/shared/slack-core.ts', OWNER_CHECK_CORE, ''],
      ['src/main/slack-routes.ts', OWNER_CHECK_MAIN, ''],
    ],
  ],
];

test('11. through the real Slack process, the fake Slack and the real host routes, each must-fail arm of the ticket turns a test red', () => {
  passed(10); // control: the arm's test is green on the unmutated tree
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoute-mutants-'));
  try {
    fs.cpSync(path.join(ROOT, 'src'), path.join(copy, 'src'), { recursive: true });
    fs.mkdirSync(path.join(copy, 'scripts'));
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts'))) if (f.startsWith('.r2-')) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(copy, 'scripts', f));
    for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(ROOT, f), path.join(copy, f));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'));
    for (const [arm, edits] of ARMS) {
      const originals = new Map<string, string>();
      for (const [file, from, to] of edits) {
        const src = fs.readFileSync(path.join(copy, file), 'utf8');
        if (!originals.has(file)) originals.set(file, src);
        assert.equal(src.split(from).length, 2, `${arm}: the anchor is not exactly once in ${file}`);
        fs.writeFileSync(path.join(copy, file), src.replace(from, to));
      }
      const r = runRig(copy, '--test-name-pattern=^10\\.');
      assert.match(r.stdout, /^not ok \d+ - 10\. /m, `${arm}: test 10 stayed green\n${r.stdout.slice(-2500)}\n${r.stderr.slice(-800)}`);
      assert.match(r.stdout, /ERR_ASSERTION|timed out waiting/, `${arm}: red for another reason\n${r.stdout.slice(-2500)}`);
      for (const [file, src] of originals) fs.writeFileSync(path.join(copy, file), src);
    }
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
});

test('12. the codebase map describes the écoute, and its fixtures use only invented Slack ids', () => {
  const map = read('docs/codebase-map/slack-bot.md');
  for (const module of ['shared/slack-listening.ts', 'main/slack-listening.ts', 'main/slack-listening-turn.ts', 'main/slack-listening-host.ts', '/slackListen', '/slack/ecoute']) assert.ok(map.includes(module), `the map names ${module}`);
  assert.match(read('CLAUDE.md'), /Écoute Slack/);
  const invented = /^(U0(OWNER01|ALICE01|BOB0001|OTHER001|SAM0000\d|DEPLOY01|BOT)|C0(CHANNEL1|PRIVATE1|OTHER001|PUBLIC01|CHAN)|T0TEAM|T0OTHER)$/;
  for (const file of [RIG, 'src/shared/slack-listening.test.ts', 'src/main/slack-listening.test.ts']) {
    for (const [id] of read(file).matchAll(/\b[UCTGW]0[A-Z0-9]{2,}\b/g)) assert.match(id, invented, `${file}: ${id} is not one of the invented fixture ids`);
  }
});
