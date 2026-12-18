// #965 (follow-up of #902, spec #890) — the texts the host and the CLI GENERATE at run time name the grammar, never an old verb, so the alias counter can reach zero (#905):
//  965.1 every generated text that tells an agent to run a command names the new form (wake order, check footer, handoff frames, refusals…);
//  965.2 the grep gate covers every string literal of src/ (not only hooks + skills) and can FAIL (a planted old name in a plain string, a template, a nested src file);
//  965.3 a session woken by the bus acts ONLY on the wake order → the BUILT CLI announces no old name to the host (counter stays empty), while the pre-#965 wake text does count.
// Must-FAIL: scripts/cli-aliases-mutants.mjs (965.* mutants) puts an old name back in the wake order / the check footer / a refusal and the owning clause goes red.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CLI_ALIASES } from '../shared/cli-aliases.ts';
import { aliasCallsView, dispatchAliasCall } from '../main/cli-alias-host.ts';
import { WAKE_ACK_LINE, WAKE_ORDER_HEADER, buildWakeOrder, isWakeOrder, wakeOrderRuns } from '../shared/bus-wake.ts';
import { busWakeCommands } from '../shared/bus-rows.ts';
import { composeBusFrame, composeDroppedNotice, composeNudge, composeOpeningTurn } from '../shared/handoff.ts';
import { renderLotMarkdown, unknownRunReadRefusalMessage, unknownRunRefusalMessage } from './bus-verbs.ts';
import { messageChannelRefusal } from '../shared/message-channel-gate.ts';
import { releaseFailureBody, releaseTimeoutBody } from '../shared/admission.ts';
import { restartTriggerLabel } from '../shared/restart-notice.ts';
import { namedByParentRefusal } from '../shared/naming-policy.ts';
import { moveRefusal } from '../shared/move-exchanges.ts';
import { loginFailureHint } from '../shared/spawn-account.ts';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const CLI = path.join(repo, 'dist-electron', 'cli.js');
const needsBuild = { skip: fs.existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'generated-texts-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));

/** Every `orchestra <word> …` a text tells to run: [first word, rest of the command line]. */
const commandsIn = (text: string): Array<{ cmd: string; first: string }> =>
  [...text.matchAll(/(?<![\w-])orchestra ([a-z][a-z-]*)((?: [a-z<][\w<>=./:-]*)*)/g)].map((m) => ({ cmd: m[0], first: m[1] }));
/** The old verb names a text calls (a first word that is a CLI_ALIASES key — a grammar noun never is one). */
const oldCallsIn = (text: string): string[] => commandsIn(text).filter((c) => Object.prototype.hasOwnProperty.call(CLI_ALIASES, c.first)).map((c) => c.cmd);

test('965.1 every generated text that tells an agent to run a command names the new grammar form', () => {
  const lot = {
    lot: 7, replay: false, count: 1, newCount: 1, run: 'run-1', reader: 'w1', messages: [{ sequence: 3, kind: 'dispatch', sender: 'ops', recipient: 'w1', thread_id: null, new: true, body: 'B', created_at: 1 }], gates: [],
  } as unknown as Parameters<typeof renderLotMarkdown>[0];
  const texts: Record<string, string> = {
    'wake order': buildWakeOrder(['run-b', 'run-a'], { newCount: 2, unackedCount: 3, oldestAt: 1_000 }),
    'wake ack line': WAKE_ACK_LINE,
    'bus row commands': busWakeCommands({ text: buildWakeOrder(['run-a']) } as never).join('\n'),
    'check markdown footer': renderLotMarkdown(lot),
    'handoff bus frame': composeBusFrame({ runId: 'run-1', pendingRunIds: ['run-2', 'run-1'] }),
    'handoff nudge': composeNudge(40, 30),
    'handoff dropped': composeDroppedNotice('busy'),
    'handoff opening': composeOpeningTurn({ summary: 'S', savedAt: 'now' }),
    'unknown run (send)': unknownRunRefusalMessage('x'),
    'unknown run (check)': unknownRunReadRefusalMessage('x', 'run-1'),
    'old channel refusal': messageChannelRefusal('w1', 'hi'),
    'admission release failure': releaseFailureBody('restart', 'ws-1', 0, 'boom'),
    'admission release timeout': releaseTimeoutBody('spawn', 'ws-1', 0, 90),
    'restart label': restartTriggerLabel('cli'),
    'named by parent': namedByParentRefusal('ops-x'),
    'move refusal': moveRefusal([{ kind: 'ask', ref: 7, member: 'S', counterparty: 'C', asker: 'S-id' } as never]),
    'login hint': loginFailureHint({ reason: 'Not logged in', workspaceId: 'ws-1', accounts: [] }),
  };
  for (const [what, text] of Object.entries(texts)) assert.deepEqual(oldCallsIn(text), [], `${what} still tells to run an old name:\n${text}`);
  // …and they do name the grammar (a text that named nothing would pass the loop above)
  assert.match(texts['wake order'], /^orchestra bus check --run run-a$/m);
  assert.match(texts['wake ack line'], /orchestra bus ack <lot-id>/);
  assert.match(texts['check markdown footer'], /orchestra bus ack 7/);
  assert.match(texts['handoff bus frame'], /orchestra bus ack <lot>/);
  assert.match(texts['handoff nudge'], /orchestra agent handoff --summary-file/);
  assert.match(texts['unknown run (check)'], /orchestra bus check/);
  assert.match(texts['old channel refusal'], /orchestra bus send --type status/);
  assert.match(texts['restart label'], /orchestra agent restart/);
  assert.match(texts['named by parent'], /orchestra workspace rename/);
  // a wake order and its parsers keep both spellings: a persisted transcript from before #965 is still a wake order
  const legacy = [WAKE_ORDER_HEADER, 'orchestra check --run run-old', 'then ack each lot you answered, even when nothing in it was new: orchestra ack <lot-id> (the id `check` prints)'].join('\n'); // old-name-ok
  assert.equal(isWakeOrder(legacy), true);
  assert.deepEqual(wakeOrderRuns(legacy), ['run-old']);
  assert.equal(isWakeOrder(texts['wake order']), true);
  assert.deepEqual(wakeOrderRuns(texts['wake order']), ['run-a', 'run-b']);
});

const GATE = path.join(repo, 'scripts', 'check-no-old-verbs-in-generated.mjs');
const gate = (root: string): { code: number; out: string } => {
  try {
    return { code: 0, out: execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', GATE, '--root', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    const x = e as { status?: number; stdout?: string; stderr?: string };
    return { code: x.status ?? -1, out: `${x.stdout ?? ''}${x.stderr ?? ''}` };
  }
};
/** A scratch root = a copy of the real src/ (minus tests; the gate reads workspaces.ts, the skill modules and the alias table) + the planted files. */
function scratch(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(home, 'gate-'));
  fs.cpSync(path.join(repo, 'src'), path.join(dir, 'src'), { recursive: true, filter: (s) => !/\.test\.tsx?$/.test(s) });
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
  return dir;
}

test('965.2 the grep gate covers every string literal of src/ and has a must-FAIL arm', () => {
  const real = gate(repo);
  assert.equal(real.code, 0, real.out);
  assert.match(real.out, /run-time string sources, \d+ old verb names, none called/);
  assert.match(real.out, /\b[1-9]\d{2,} run-time string sources/, 'the walk reaches the whole of src/ (hundreds of files), not a short list');
  // must-FAIL: an old name in a plain string, a template literal, a refusal in a file no list names — each reported by file:line
  const plain = gate(scratch({ 'src/cli/new-verb.ts': "export const usage = 'run orchestra send --type status';\n" }));
  assert.equal(plain.code, 1);
  assert.match(plain.out, /src\/cli\/new-verb\.ts:1: `orchestra send` → bus send \(a run-time text\)/);
  const tpl = gate(scratch({ 'src/main/new-notice.ts': 'const x = 1;\nexport const t = (id: string) => `then run \\`orchestra check --run ${id}\\``;\n' }));
  assert.equal(tpl.code, 1);
  assert.match(tpl.out, /src\/main\/new-notice\.ts:2: `orchestra check`/);
  const multi = gate(scratch({ 'src/shared/multi.ts': 'export const t = `line one\nline two: orchestra ack 4\n`;\n' }));
  assert.equal(multi.code, 1);
  assert.match(multi.out, /src\/shared\/multi\.ts:2: `orchestra ack`/);
  const jsx = gate(scratch({ 'src/renderer/Hint.tsx': 'export const Hint = () => <p>run orchestra peers to list them</p>;\n' }));
  assert.equal(jsx.code, 1);
  assert.match(jsx.out, /src\/renderer\/Hint\.tsx:1: `orchestra peers`/);
  // not a text a session reads: a comment, a regex literal, a test, the alias table, a declared exemption
  const quiet = gate(scratch({
    'src/cli/c.ts': '// orchestra send is an old name (comment)\n/* orchestra check */\nexport const re = /^orchestra check --run \\S+$/;\n',
    'src/cli/c.test.ts': "export const t = 'orchestra send';\n",
    'src/shared/x.matrix.ts': "export const m = 'orchestra delete';\n",
    'src/cli/exempt.ts': "export const legacy = 'orchestra ack <lot-id>'; // old-name-ok: a pre-#965 transcript line\n",
    'src/cli/exempt2.ts': "// old-name-ok: the frozen text below\nexport const legacy = 'orchestra check --run r';\n",
  }));
  assert.equal(quiet.code, 0, quiet.out);
  // the new spelling never trips it
  assert.equal(gate(scratch({ 'src/cli/ok.ts': "export const u = 'orchestra bus send --type status, orchestra workspace spawn, orchestra account list';\n" })).code, 0);
});

// ── 965.3 a session woken by the bus, acting ONLY on the wake order, moves no old-name counter ─────────────────────────────────────────
const sock = path.join(home, 'h.sock');
const routes: string[] = [];
process.env.ORCHESTRA_HOME = home; // the counter module reads it at call time
const server = http.createServer((req, res) => {
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    routes.push(req.url ?? '');
    const msg = JSON.parse(raw || '{}') as Record<string, unknown>;
    const reply = req.url === '/aliasCall' ? dispatchAliasCall(msg) : {};
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
});
const listening = needsBuild.skip ? Promise.resolve() : new Promise<void>((r) => server.listen(sock, r));
after(() => { server.closeAllConnections(); server.close(); });

/** What the woken session runs: every `orchestra …` line of the order, plus the command the ack line names (lot id filled in). */
const commandsOfOrder = (order: string): string[][] =>
  order.split('\n').flatMap((l) => {
    const t = l.trim();
    const m = /(?:^|: )(orchestra [a-z][a-z-]*(?: [a-z][a-z-]*)?(?: --run \S+| <lot-id>)?)/.exec(t);
    return m ? [m[1].replace('<lot-id>', '1').split(' ').slice(1)] : [];
  });

async function actOn(order: string): Promise<{ ran: string[][]; stderr: string; announced: number }> {
  await listening;
  const ran = commandsOfOrder(order);
  const before = routes.filter((r) => r === '/aliasCall').length;
  let stderr = '';
  for (const argv of ran) {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, ORCHESTRA_HOME: home, ORCHESTRA_SOCK: sock, ORCHESTRA_NO_AUTOSTART: '1' };
    try { await run(process.execPath, [CLI, ...argv], { env, timeout: 20000 }); } catch (e) { stderr += (e as { stderr?: string }).stderr ?? ''; }
  }
  return { ran, stderr, announced: routes.filter((r) => r === '/aliasCall').length - before };
}

test('965.3 a session woken by the bus, acting only on the wake order, increments no old-name counter', needsBuild, async () => {
  const order = buildWakeOrder(['run-a', 'run-b'], { newCount: 1, unackedCount: 1, oldestAt: 0 });
  const woken = await actOn(order);
  assert.deepEqual(woken.ran, [['bus', 'check', '--run', 'run-a'], ['bus', 'check', '--run', 'run-b'], ['bus', 'ack', '1']], 'the order was parsed into the check lines + the ack command');
  assert.equal(woken.announced, 0, `the CLI announced an old name to the host:\n${woken.stderr}`);
  assert.ok(!woken.stderr.includes('renamed:'), `an old name was hinted:\n${woken.stderr}`);
  assert.deepEqual(aliasCallsView(), [], 'the host counter is untouched');
  // positive control (the instrument can see an old name): the pre-#965 wake order is counted, once per command, with the hint
  const legacy = [WAKE_ORDER_HEADER, 'orchestra check --run run-a', 'then ack each lot you answered: orchestra ack <lot-id>'].join('\n'); // old-name-ok
  const old = await actOn(legacy);
  assert.equal(old.announced, 2, `the old wake text moves the counter:\n${old.stderr}`);
  assert.match(old.stderr, /renamed: use orchestra bus check/);
  assert.deepEqual(aliasCallsView().map((c) => c.name).sort(), ['ack', 'check']);
});
