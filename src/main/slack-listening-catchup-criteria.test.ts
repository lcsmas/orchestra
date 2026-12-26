// #1077 criteria tests. 1–7 drive the real flow (CLI → hooks socket → host → Slack process → fake Slack → session queue) in
// slack-listening-catchup.real-host.rig.ts, run here in a child under scripts/.r2-register.mjs; each test asserts ITS subtest passed.
// 8 and 9 run the ticket's must-fail arms as mutants of a SCRATCH COPY of the sources; 10 reads the map and the fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSlackApi } from '../slack-bot/api.ts';
import { startFakeSlack } from '../slack-bot/fake-slack.ts';
import { readSlackSince } from '../slack-bot/history.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RIG = 'src/main/slack-listening-catchup.real-host.rig.ts';
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

const runRig = (root: string, ...extra: string[]): { status: number | null; stdout: string; stderr: string } =>
  spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--test', '--test-force-exit', ...extra, RIG], {
    cwd: root, encoding: 'utf8', timeout: 400_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ORCHESTRA_SESSION_KEY: '', ORCHESTRA_WS_ID: '', ORCHESTRA_SOCK: '' }, // a child `--test` under a runner would inherit NODE_TEST_CONTEXT and print no TAP
  });

let whole: ReturnType<typeof runRig> | undefined;
const passed = (n: number | string): void => {
  whole ??= runRig(ROOT);
  assert.match(whole.stdout, new RegExp(`^ok \\d+ - ${n}\\. `, 'm'), `subtest "${n}." did not pass (rig exit ${whole.status})\n${whole.stdout.slice(-4000)}\n${whole.stderr.slice(-1500)}`);
};

for (const [n, what] of [
  [1, 'on every reconnection each listened place is read from the last delivered message; what was missed wakes the agent, oldest first, in one turn'],
  ['1b', 'a whole-channel écoute is read again too'],
  ['1c', 'a message read again reads as a live one (/me, a file with no text, a custom-name bot)'],
  ['1d', 'a bot lookup that fails during a re-read has the place read again'],
  [2, 'a message seen both live and by the catch-up wakes once'],
  [3, 'a message counts as delivered only once the host accepted the turn; a crash in between delivers it again'],
  [4, 'écoutes survive a restart of the app, the daemon and the Slack process'],
  [5, 'an agent in Veille is resumed, through the same gates as other host-triggered turns'],
  [6, 'a paused agent is not woken during the Pause and gets everything at the Reprise'],
  [7, "a gap longer than one page of history is read completely, and Slack's rate limit is respected"],
] as const) {
  test(`${n}. ${what}`, () => passed(n));
}

test('7b. a whole-channel place reads every thread answered during the gap, however old its parent', async () => {
  const fake = await startFakeSlack({ bot: 'xoxb-fake', app: 'xapp-fake' });
  const api = createSlackApi({ botToken: 'xoxb-fake', appToken: 'xapp-fake', base: fake.apiBase });
  const m = (ts: string, extra: Record<string, unknown> = {}) => ({ ts, user: 'U0ALICE01', text: ts, ...extra });
  /** A parent at `ts` answered at `reply`. */
  const answered = (ts: string, reply: string) => [m(ts, { thread_ts: ts, reply_count: 1, latest_reply: reply }), m(reply, { thread_ts: ts })];
  fake.setThread('C0CHANNEL1', [
    ...answered('100.000001', '2900.000001'), // the oldest message of the channel
    ...Array.from({ length: 1500 }, (_, i) => m(`${200 + i}.000001`)),
    ...answered('2000.000001', '2901.000001'), // the last delivered message's own thread
    m('2500.000001'),
  ]);
  try {
    const got = await readSlackSince(api, { channel: 'C0CHANNEL1', oldest: '2000.000001' });
    assert.deepEqual(got.map((x) => String(x.ts)).sort(), ['2500.000001', '2900.000001', '2901.000001']);
  } finally {
    await fake.close();
  }
});

/** The ticket's must-fail arms (and the two ways a catch-up loses a message), each as the source edit that breaks it, with the test it turns red. */
const ARMS: [string, number, [string, string, string][]][] = [
  ['a missed message is not read again', 1, [['src/main/slack-routes.ts', 'catchup.connected(); // #1077', '; // #1077']]],
  [
    'a paused agent is woken',
    6,
    [
      ['src/main/agent-sdk.ts', "(await sdkSendAwaitingStart(wsId, text, undefined, 2 ** 31 - 1, 'auto', withdraw))", "(await sdkSendAwaitingStart(wsId, text, undefined, 2 ** 31 - 1, 'human', withdraw))"],
      ['src/main/slack-listening-turn.ts', "  if (d.paused(workspaceId)) return 'held';\n", ''],
    ],
  ],
  [
    'a message is marked delivered before the host accepted it',
    3,
    [['src/main/slack-listening-turn.ts', '  let ok = false;\n  try {', '  record();\n  let ok = false;\n  try {']],
  ],
  ['the pending copy of an unaccepted turn is replayed too', 3, [['src/main/agent-sdk.ts', '.filter((p) => !isUnacceptedSlackListeningTurn(wsId, p.text));', ';']]],
  ['a live message overtakes the ones missed', 2, [['src/main/slack-routes.ts', 'if (!catchup.hold(e.id, message)) wakeListening(e, message);', 'wakeListening(e, message);']]],
  ['only one page of history is read', 7, [['src/slack-bot/history.ts', "if (!cursor) break;", 'break;']]],
];

/** Runs the arms on a copy of the sources; each must turn its own subtest red on an assertion. */
function mustTurnRed(arms: typeof ARMS): void {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'catchup-mutants-'));
  try {
    fs.cpSync(path.join(ROOT, 'src'), path.join(copy, 'src'), { recursive: true });
    fs.mkdirSync(path.join(copy, 'scripts'));
    for (const f of fs.readdirSync(path.join(ROOT, 'scripts'))) if (f.startsWith('.r2-')) fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(copy, 'scripts', f));
    for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(ROOT, f), path.join(copy, f));
    fs.mkdirSync(path.join(copy, 'scripts', 'lib'));
    fs.copyFileSync(path.join(ROOT, 'scripts/lib/rig-bus.mjs'), path.join(copy, 'scripts/lib/rig-bus.mjs'));
    // The SQLite binding for this node's ABI: in CI only build/bus-abi has it.
    const abi = path.join(ROOT, 'build', 'bus-abi');
    if (fs.existsSync(abi)) {
      fs.mkdirSync(path.join(copy, 'build'));
      fs.symlinkSync(abi, path.join(copy, 'build', 'bus-abi'));
    }
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules'));
    for (const [arm, n, edits] of arms) {
      const originals = new Map<string, string>();
      for (const [file, from, to] of edits) {
        const src = fs.readFileSync(path.join(copy, file), 'utf8');
        if (!originals.has(file)) originals.set(file, src);
        assert.equal(src.split(from).length, 2, `${arm}: the anchor is not exactly once in ${file}`);
        fs.writeFileSync(path.join(copy, file), src.replace(from, () => to));
      }
      const r = runRig(copy, `--test-name-pattern=^${n}\\.`);
      assert.match(r.stdout, new RegExp(`^not ok \\d+ - ${n}\\. `, 'm'), `${arm}: test ${n} stayed green\n${r.stdout.slice(-2500)}\n${r.stderr.slice(-800)}`);
      assert.match(r.stdout, /ERR_ASSERTION|timed out waiting/, `${arm}: red for another reason\n${r.stdout.slice(-2500)}`);
      for (const [file, src] of originals) fs.writeFileSync(path.join(copy, file), src);
    }
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
}

test('8. must-fail: a missed message not read again; a paused agent woken; a message marked delivered before the host accepted it', () => {
  for (const n of [1, 3, 6]) passed(n); // control: green on the unmutated tree
  mustTurnRed(ARMS.slice(0, 3));
});

test('9. through the real Slack process, the fake Slack and the real host routes, each must-fail arm turns a test red', () => {
  for (const n of [2, 7]) passed(n);
  mustTurnRed(ARMS.slice(3));
});

test('10. the codebase map describes the catch-up, and the fixtures use only invented Slack ids', () => {
  const map = read('docs/codebase-map/slack-bot.md');
  for (const part of ['#1077', 'main/slack-listening-catchup.ts', 'slack-bot/history.ts', 'read-since']) assert.ok(map.includes(part), `the map names ${part}`);
  const invented = /^(U0(OWNER01|ALICE01|BOB0001|OTHER001|DEPLOY1|BOT)|C0(CHANNEL1)|T0TEAM)$/;
  for (const file of [RIG, 'src/main/slack-listening-catchup-criteria.test.ts']) {
    for (const [id] of read(file).matchAll(/\b[UCTGW]0[A-Z0-9]{2,}\b/g)) assert.match(id, invented, `${file}: ${id} is not one of the invented fixture ids`);
  }
});
