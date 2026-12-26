// #1138 — a wait of « T'attend » told in Slack and answered there. The whole flow, wired as the product wires it: a turn end → the REAL judge host
// (#1135; only the `claude` program is replaced) → the REAL wait store → the REAL host (`startSlackBotHost`) → the REAL Slack process against a FAKE
// Slack → the REAL session queue, where only the SDK's `query` is replaced; the composer's handler and the REAL CLI → hooks socket for the rest. The daemon restart is a SECOND process on the same home (RIG_ROLE=daemon).
// Run by slack-wait-criteria.test.ts under scripts/.r2-register.mjs. All names, ids and messages are invented (public repo).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(HERE), '..', '..');
/** The restarted daemon: same home, same fake Slack, no tests; it prints what its agents receive. */
const DAEMON = process.env.RIG_ROLE === 'daemon';
const root = DAEMON ? process.env.HOME! : fs.mkdtempSync(path.join(os.tmpdir(), 'slack-wait-'));
if (!DAEMON) {
  for (const k of Object.keys(process.env)) if (k.startsWith('ORCHESTRA_')) delete process.env[k];
  process.env.ORCHESTRA_HOME = path.join(root, '.orchestra');
  process.env.HOME = root;
  process.env.XDG_RUNTIME_DIR = root; // the hooks socket stays in the scratch dir
  process.env.DOCKER_HOST = 'unix:///nonexistent-docker.sock';
  fs.mkdirSync(process.env.ORCHESTRA_HOME, { recursive: true });
}
/** One file per verdict still to give: `{match, out}`; the fake model consumes the one whose `match` ends the judged message. */
const VERDICTS = path.join(root, 'verdicts');
if (!DAEMON) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(VERDICTS);
  fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('fs'), path = require('path');
if (process.argv.includes('--version')) { console.log('2.1.355 (Claude Code)'); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const said = /<agent_final_message>\\n([\\s\\S]*?)\\n<\\/agent_final_message>/.exec(input)?.[1] ?? '';
  let out = { verdict: 'termine', sure: true, line: '' };
  for (const f of fs.readdirSync(${JSON.stringify(VERDICTS)})) {
    const at = path.join(${JSON.stringify(VERDICTS)}, f);
    const v = JSON.parse(fs.readFileSync(at, 'utf8'));
    if (said !== v.match) continue;
    out = v.out;
    fs.rmSync(at);
    break;
  }
  console.log(JSON.stringify({ is_error: false, result: '', structured_output: out }));
});
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
}

const TOKENS = { bot: 'xoxb-1111-fake-bot-token-AAAA', app: 'xapp-1-fake-app-token-BBBB' };
const { startFakeSlack } = await import('../slack-bot/fake-slack.ts');
const fake = DAEMON ? null! : await startFakeSlack(TOKENS);
if (!DAEMON) process.env.ORCHESTRA_SLACK_API_BASE = fake.apiBase;

const { initPlatform } = await import('./platform/index.ts');
initPlatform({
  kind: 'headless-slack-wait-test', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => root, getLogsDir: () => `${root}/logs`, getAppVersion: () => '0.0.0-test', getAppMetrics: () => [],
  isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8'),
} as never);
const { store } = await import('./store.ts');
await (store as unknown as { load?: () => Promise<void> }).load?.();
const sdk = await import('./agent-sdk.ts');
const host = await import('./slack-host.ts');
const judgeHost = await import('./wait-judge-host.ts');
const { startProductionHumanWaitSources } = await import('./human-wait-host.ts');
const { apiHandlers } = await import('./api-handlers.ts');
const hooks = await import('./hooks-server.ts');
const waits = await import('./human-waits.ts');
const { setSlackToken } = await import('./secrets.ts');
const { registerSessionKey } = await import('./session-identity-host.ts');
const { recordLinkedThread, linkedThreadKey } = await import('./slack-linked-thread.ts');

const OWNER = 'U0OWNER01';
const ALICE = 'U0ALICE01';
const DM = 'D0OWNER01';
const CHAN = 'C0CHANNEL1';
const TEAM = 'T0TEAM';
const PHONE = { tailnetHost: 'box.tail0000.ts.net', servePort: 8443 };

// ---------- the fake SDK: the CLI side of a session ----------

interface Turn { ws: string; text: string }
const turns: Turn[] = [];
const holding = new Set<string>();
type CanUseTool = (tool: string, input: Record<string, unknown>, o: Record<string, unknown>) => Promise<unknown>;
/** Each session's permission bridge: what the CLI calls to ask a formal question. */
const canUseTools = new Map<string, CanUseTool>();
const running = new Map<string, () => void>();
/** What the agent's next finished turn says. */
const says = new Map<string, string>();
const cwdToWs = new Map<string, string>();
for (const w of store.workspaces) cwdToWs.set(w.worktreePath, w.id);

sdk.__setQueryFactoryForTests((({ prompt, options }: { prompt: AsyncIterable<{ message?: { content?: unknown } }>; options?: { cwd?: string; canUseTool?: CanUseTool } }) => {
  const ws = cwdToWs.get(options?.cwd ?? '') ?? '?';
  if (options?.canUseTool) canUseTools.set(ws, options.canUseTool);
  const out: unknown[] = [];
  let notify: (() => void) | null = null;
  const push = (m: unknown): void => { out.push(m); notify?.(); notify = null; };
  let closed = false;
  const result = (): void => push({ type: 'result', subtype: 'success', session_id: `s-${ws}`, is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, result: says.get(ws) ?? `done for ${ws}` });
  push({ type: 'system', subtype: 'init', session_id: `s-${ws}`, tools: [], slash_commands: [] });
  void (async () => {
    for await (const m of prompt) {
      const content = m.message?.content;
      const turn = { ws, text: typeof content === 'string' ? content : JSON.stringify(content) };
      turns.push(turn);
      if (DAEMON) process.stdout.write(`RIG ${JSON.stringify({ turn })}\n`);
      if (holding.has(ws)) running.set(ws, result);
      else setTimeout(result, 20);
    }
  })().catch(() => {});
  return {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        while (out.length) yield out.shift();
        await new Promise<void>((r) => { notify = r; });
      }
    },
    close: () => { closed = true; notify?.(); },
    interrupt: async () => {},
    request: async () => ({ subtype: 'success' }),
    setModel: async () => {}, setPermissionMode: async () => {}, applyFlagSettings: async () => {},
    mcpServerStatus: async () => [], supportedCommands: async () => [], supportedModels: async () => [],
    getContextUsage: async () => { await new Promise(() => {}); },
  };
}) as never);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, what: string, ms = 20_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};
const connectedNow = (): boolean => host.slackBotView().health.state === 'connected';

let judging = false;
async function startHost(): Promise<void> {
  await hooks.startHooksServer();
  if (!judging) judgeHost.startWaitJudgeHost();
  judging = true;
  host.setSlackBotScriptForTest(path.join(ROOT, 'src/slack-bot/index.ts'), ['--experimental-strip-types', '--disable-warning=ExperimentalWarning']);
  host.startSlackBotHost();
}

if (DAEMON) {
  await startHost();
  await until(connectedNow, 'the restarted daemon to connect', 30_000);
  process.stdout.write(`RIG ${JSON.stringify({ ready: true })}\n`);
  process.stdin.resume();
  process.stdin.on('end', () => {
    host.stopSlackBotHost();
    hooks.stopHooksServer();
    process.exit(0);
  });
} else {
  // ---------- the world ----------

  interface Ws { id: string; key: string; name: string }
  let n = 0;
  const repoDir = (name: string): string => path.join(root, 'repos', name);
  const addRepo = async (name: string): Promise<string> => {
    fs.mkdirSync(repoDir(name), { recursive: true });
    await store.addRepo({ path: repoDir(name), name, defaultBranch: 'main' });
    return repoDir(name);
  };
  /** A live top-level workspace with a session key; its first turn is running (held) until `finish`. */
  async function workspace(name: string, extra: { repoPath?: string; slackFilLie?: boolean } = {}): Promise<Ws> {
    const id = `ws-w-${++n}`;
    const dir = path.join(root, 'trees', id);
    fs.mkdirSync(dir, { recursive: true });
    cwdToWs.set(dir, id);
    await store.upsertWorkspace({ id, name: id, branch: id, spaceName: name, kind: 'scratch', repoPath: extra.repoPath ?? '', worktreePath: dir, status: 'idle', createdAt: Date.now(), hasInput: false, ...(extra.slackFilLie ? { slackFilLie: true } : {}) } as never);
    const key = `key-${id}`;
    registerSessionKey(id, key);
    holding.add(id);
    await sdk.sdkSend(id, 'start working', undefined, undefined, undefined, false, false, 'human');
    await until(() => running.has(id), `the turn of ${id}`);
    return { id, key, name };
  }
  const finish = (id: string): void => { const r = running.get(id); running.delete(id); r?.(); };
  const turnsOf = (ws: Ws): Turn[] => turns.filter((t) => t.ws === ws.id);

  const MESSAGE = 'I drafted the monthly summary.\nShall I publish it? Reply SEND OK.';
  let verdictN = 0;
  /** A turn (a machine one unless the first still runs) ends on `message`; the judge (#1135) reads it and opens or updates the wait. */
  async function endsWaiting(ws: Ws, line: string, o: { message?: string; sure?: boolean } = {}) {
    // Numbered: a judgement still running for an earlier turn (any workspace) must not take this verdict.
    const message = `${o.message ?? MESSAGE}\n(tour ${++verdictN})`;
    const sure = o.sure !== false;
    const verdict = path.join(VERDICTS, `${verdictN}.json`);
    // The turn of an earlier reply ends first: it must not be the one that says `message`.
    if (!running.has(ws.id)) {
      await until(() => !sdk.sdkRunningTurn(ws.id), 'the earlier turn to end');
      await sleep(100);
    }
    fs.writeFileSync(verdict, JSON.stringify({ match: message, out: { verdict: 'attend', sure, line } }));
    says.set(ws.id, message);
    holding.delete(ws.id);
    if (running.has(ws.id)) finish(ws.id);
    else await sdk.sdkSend(ws.id, 'go on');
    await until(() => !fs.existsSync(verdict), `the judge about « ${line} »`);
    await until(() => waits.wordsWaitOf(ws.id)?.line === line && waits.wordsWaitOf(ws.id)?.sure === sure, `the wait « ${line} »`);
    await sleep(150);
    return waits.wordsWaitOf(ws.id)!;
  }
  /** The human writes from the composer — the window's own handler. */
  const composer = (ws: Ws, text: string): Promise<void> => (apiHandlers as unknown as { agentSdkSend(id: string, text: string): Promise<void> }).agentSdkSend(ws.id, text);
  const isOpen = (ws: Ws): boolean => waits.listHumanWaits().some((w) => w.workspaceId === ws.id);

  const waitPosts = (ws: Ws): ReturnType<typeof fake.posts> => fake.posts().filter((p) => p.text.startsWith(`*${ws.name}* — `));
  async function waitPost(ws: Ws, nth = 1): Promise<{ channel: string; thread_ts?: string; text: string; ts: string }> {
    await until(() => waitPosts(ws).filter((p) => p.ts).length >= nth, `the message of ${ws.name}`);
    await sleep(200); // main records the thread when the process answers
    return waitPosts(ws).filter((p) => p.ts)[nth - 1];
  }
  let msgN = 0;
  const nextTs = (): string => `1900000${String(++msgN).padStart(3, '0')}.000100`;
  const written: { ts: string; user: string; text: string; thread_ts: string }[] = [];
  /** A message in a thread; like Slack, the thread then holds it beside the bot's own posts — what the agent's prompt is built from. */
  const replies = (rootPost: { ts: string }, text: string, user = OWNER, ts = nextTs()): Promise<void> => {
    written.push({ ts, user, text, thread_ts: rootPost.ts });
    fake.setThread(DM, [...fake.posts().filter((p) => p.ts).map((p) => ({ ts: p.ts, bot_id: 'B0BOT0001', text: p.text, thread_ts: p.thread_ts ?? p.ts })), ...written]);
    return fake.deliver(fake.dm({ user, channel: DM, text, ts, threadTs: rootPost.ts }));
  };
  const ownerItems = (text: string): string[] => [...text.matchAll(/· owner · [^\n]*\n`{3,}text\n([\s\S]*?)\n`{3,}/g)].map((m) => m[1]);
  /** The turn of `ws` whose request is `text`: the thread shown as context before it, and the owner's messages in that context. */
  async function contextOf(ws: Ws, text: string): Promise<{ context: string; owner: string[] }> {
    const request = `the only instruction)\n\n${text}`;
    await until(() => turnsOf(ws).some((t) => t.text.endsWith(request)), `the turn asking « ${text} »`);
    const context = turnsOf(ws).find((t) => t.text.endsWith(request))!.text.slice(0, -request.length);
    return { context, owner: ownerItems(context) };
  }
  const notesIn = (rootPost: { ts: string }): string[] => fake.posts().filter((p) => p.thread_ts === rootPost.ts).map((p) => p.text);
  const marks = (rootPost: { ts: string }): string[] => fake.calls.filter((c) => c.method === 'chat.update' && c.body.ts === rootPost.ts).map((c) => String(c.body.text));
  const postedAll = (): number => fake.calls.filter((c) => c.method === 'chat.postMessage').length;

  const cli = (argv: string[], as: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--input-type=module', '-e', "const { runCli } = await import('./src/cli/index.ts'); await runCli(process.argv.slice(1));", '--', ...argv], {
        cwd: ROOT,
        env: { PATH: process.env.PATH, HOME: root, ORCHESTRA_HOME: process.env.ORCHESTRA_HOME, XDG_RUNTIME_DIR: root, ORCHESTRA_SOCK: hooks.getHookSocketPath()!, ORCHESTRA_NO_AUTOSTART: '1', ...as },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
    });
  const cliOk = async (...argv: string[]): Promise<string> => {
    const r = await cli(argv);
    assert.equal(r.code, 0, `orchestra ${argv.join(' ')}: ${r.err || r.out}`);
    return r.out;
  };

  before(async () => {
    // No quiet hours (#1139): these arms assert a message as soon as a wait opens. Messages off until test 1 turns them on.
    await store.setSlackBotSettings({ enabled: true, slackUserId: OWNER, defaultRepo: '', waitMessages: false, waitDelayMin: 0, quietStart: '00:00', quietEnd: '00:00' });
    await store.setAccesMobileSettings({ ...store.getAccesMobileSettings(), ...PHONE });
    await setSlackToken('bot', TOKENS.bot);
    await setSlackToken('app', TOKENS.app);
    fake.setUsers([{ id: OWNER, name: 'olive' }, { id: ALICE, name: 'alice.martin', profile: { display_name: 'Alice' } }]);
    fake.setIms([{ id: DM, user: OWNER }]);
    await startHost();
    await until(() => fake.connections() === 1 && connectedNow(), 'the Slack process to connect', 30_000);
    await cliOk('settings', 'set', 'wait-judge.enabled', 'true');
  });

  after(async () => {
    host.stopSlackBotHost();
    judgeHost.stopWaitJudgeHost();
    hooks.stopHooksServer();
    await fake.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('1. switched off: a sure wait posts nothing until the switch is turned on through the CLI', async () => {
    assert.match(await cliOk('settings', 'get', 'slack.wait-messages'), /false/);
    const ws = await workspace('Export comptable');
    await endsWaiting(ws, 'Valider l’envoi du récapitulatif');
    await sleep(800);
    assert.equal(postedAll(), 0, 'nothing is posted while the messages are off');
    await cliOk('settings', 'set', 'slack.wait-messages', 'true');
    const p = await waitPost(ws);
    assert.equal(p.channel, OWNER, 'the owner’s direct message with the bot');
    assert.equal(p.thread_ts, undefined, 'its own thread');
    await cliOk('wait', 'settle', waits.wordsWaitOf(ws.id)!.id);
  });

  test('2. a sure wait posts ONE message with the five parts; an unsure one posts nothing', async () => {
    const ws = await workspace('Relance mensuelle');
    const unsure = await workspace('Peut-être');
    await endsWaiting(unsure, 'Confirmer le format', { sure: false });
    const wait = await endsWaiting(ws, 'Valider la relance des clients', { message: 'I drafted the reminder.\n**Shall I send it?** Reply SEND OK.' });
    const p = await waitPost(ws);
    await endsWaiting(ws, wait.line, { message: 'I drafted the reminder.\n**Shall I send it?** Reply SEND OK.' }); // judged again: still the same wait
    await sleep(800);
    assert.equal(waitPosts(ws).length, 1, 'one message');
    assert.match(p.text, /^\*Relance mensuelle\* — /, 'the workspace');
    assert.match(p.text, /Valider la relance des clients/, 'what is expected');
    assert.match(p.text, /\*Shall I send it\?\* Reply SEND OK\./, 'the end of the agent’s message');
    assert.ok(p.text.includes(`<https://${PHONE.tailnetHost}:${PHONE.servePort}/#w=${ws.id}|Ouvrir dans Orchestra>`), `the link: ${p.text}`);
    assert.match(p.text, /Réponds dans ce fil/);
    assert.equal(waitPosts(unsure).length, 0, 'the unsure one posts nothing');
    assert.ok(isOpen(unsure), 'and stays listed');
    // Judged again, sure this time: it is posted then.
    await endsWaiting(unsure, 'Confirmer le format');
    // « Il m'attendait » (#1137) opens a wait no model was sure of: listed, not sent.
    const missed = await workspace('Marked by hand');
    await cliOk('wait', 'missed', missed.id);
    await sleep(800);
    assert.ok(isOpen(missed), 'listed');
    assert.equal(waitPosts(missed).length, 0, 'not sent');
    await waitPost(unsure);
  });

  test('3. the owner’s reply in the thread reaches that agent, ends the wait and starts no workspace; another agent gets nothing', async () => {
    const a = await workspace('Agent alpha');
    const b = await workspace('Agent beta');
    await endsWaiting(a, 'Choisir la variante A ou B');
    await endsWaiting(b, 'Donner accès au dossier');
    const pa = await waitPost(a);
    const pb = await waitPost(b);
    assert.notEqual(pa.ts, pb.ts);
    const count = store.workspaces.length;
    const [beforeA, beforeB] = [turnsOf(a).length, turnsOf(b).length];
    says.set(b.id, 'Access noted, I carry on.');
    await replies(pb, 'the access is given');
    await until(() => turnsOf(b).some((t) => t.text.includes('the access is given')), 'the reply at beta');
    await until(() => !isOpen(b), 'beta’s wait ended');
    await sleep(400);
    assert.equal(turnsOf(a).length, beforeA, 'the reply reached no other agent');
    assert.equal(turnsOf(b).length, beforeB + 1, 'one turn');
    assert.ok(isOpen(a), 'alpha still waits');
    assert.equal(store.workspaces.length, count, 'no workspace started');
    assert.equal(marks(pb).length, 0, 'answered in Slack: no « Répondu dans Orchestra »');
    await until(() => fake.posts().some((p) => p.channel === DM && p.thread_ts === pb.ts && p.text.includes('Access noted, I carry on.')), 'the agent’s answer in that thread');
  });

  test('4. a wait answered or settled in Orchestra marks its message', async () => {
    const answered = await workspace('Answered at the desk');
    const dismissed = await workspace('Nothing to do');
    await endsWaiting(answered, 'Confirmer la date');
    await endsWaiting(dismissed, 'Relire la note');
    const pa = await waitPost(answered);
    const pd = await waitPost(dismissed);
    await composer(answered, 'the date is the 12th');
    await cliOk('wait', 'settle', waits.wordsWaitOf(dismissed.id)!.id);
    await until(() => marks(pa).length > 0 && marks(pd).length > 0, 'both messages marked');
    await sleep(300);
    for (const p of [pa, pd]) {
      assert.equal(marks(p).length, 1, 'marked once');
      assert.ok(marks(p)[0].startsWith(p.text), 'the wait stays readable');
      assert.match(marks(p)[0], /Répondu dans Orchestra/);
    }
  });

  test('5. in a settled thread a bare approval is not passed on and gets a note; any other text reaches the agent', async () => {
    const ws = await workspace('Settled thread');
    await endsWaiting(ws, 'Valider le brouillon');
    const old = await waitPost(ws);
    await composer(ws, 'the draft is fine');
    await until(() => !isOpen(ws), 'answered in Orchestra');
    // The agent now waits for something else: a late « ok » on the old thread must not approve it.
    await endsWaiting(ws, 'Supprimer les anciennes données');
    const second = await waitPost(ws, 2);
    const before = turnsOf(ws).length;
    let notes = 0;
    for (const word of ['ok', 'oui', 'go', 'send ok', 'Vas-y !', '👍', '+1', 'vas-y envoie-le']) {
      await replies(old, word);
      notes += 1;
      await until(() => notesIn(old).filter((t) => /déjà réglée/.test(t)).length === notes, `the note for « ${word} »`);
    }
    await sleep(400);
    assert.equal(turnsOf(ws).length, before, 'nothing reached the agent');
    assert.ok(isOpen(ws), 'the new wait is untouched');
    assert.equal(marks(second).length, 0);
    holding.add(ws.id);
    await replies(old, 'ok, but rename the file first');
    const first = await contextOf(ws, 'ok, but rename the file first'); // any other text reaches the agent
    assert.match(first.context, /Valider le brouillon/, 'the thread is shown as context');
    assert.deepEqual(first.owner, [], 'no refused approval comes back as context');
    // Nor through the agent's own read of that thread, during its turn.
    await until(() => running.has(ws.id), 'the turn held');
    const read = await cli(['slack', 'read'], { ORCHESTRA_WS_ID: ws.id, ORCHESTRA_SESSION_KEY: ws.key });
    assert.equal(read.code, 0, read.err || read.out);
    assert.match(read.out, /Valider le brouillon/, 'the wait’s own thread is read');
    assert.deepEqual(ownerItems(read.out), ['ok, but rename the file first'], 'refused approvals are not listed');
    holding.delete(ws.id);
    finish(ws.id);
    await until(() => !isOpen(ws), 'and answers what the agent waits for now');
    await sleep(400);
    assert.equal(marks(second).length, 0, 'answered in Slack, not in Orchestra');
    await replies(old, 'and keep a copy');
    assert.deepEqual((await contextOf(ws, 'and keep a copy')).owner, ['ok, but rename the file first'], 'only the bare approvals are left out');

    // A thread settled by the Slack answer itself: the second « ok » is not passed on either.
    const twice = await workspace('Twice ok');
    await endsWaiting(twice, 'Publier la page');
    const p = await waitPost(twice);
    const start = turnsOf(twice).length;
    await replies(p, 'ok');
    await until(() => turnsOf(twice).length === start + 1, 'the first « ok » is the answer');
    await replies(p, 'ok');
    await until(() => notesIn(p).some((t) => /déjà réglée/.test(t)), 'the note');
    await sleep(400);
    assert.equal(turnsOf(twice).length, start + 1, 'approved once');
  });

  test('6. an agent started from Slack gets no second message', async () => {
    const born = await workspace('Born from Slack', { slackFilLie: true });
    const linked = await workspace('Linked thread');
    recordLinkedThread(linkedThreadKey({ team: TEAM, channel: CHAN, threadTs: '1700000500.000100' }), linked.id);
    const from = postedAll();
    await endsWaiting(born, 'Choisir un titre');
    await endsWaiting(linked, 'Choisir une image');
    await sleep(900);
    assert.equal(waitPosts(born).length + waitPosts(linked).length, 0);
    assert.deepEqual(fake.calls.filter((c) => c.method === 'chat.postMessage').slice(from).filter((c) => c.body.channel === OWNER), [], 'nothing in the direct messages');
    assert.ok(isOpen(born) && isOpen(linked), 'both stay listed');
  });

  test('7. a post Slack refuses is tried again; the wait stays listed', async () => {
    const ws = await workspace('Refused once');
    fake.failNext('chat.postMessage', 'internal_error');
    await endsWaiting(ws, 'Signer le document');
    await until(() => waitPosts(ws).length >= 1, 'the first try');
    assert.ok(isOpen(ws), 'listed while Slack refuses');
    await until(() => waitPosts(ws).some((p) => p.ts), 'posted again');
    assert.equal(waitPosts(ws).length, 2, 'one refused, one taken');
    assert.ok(isOpen(ws));
  });

  test('8. a repo switched off never posts; the switches are set through the CLI and the app’s handlers', async () => {
    const quiet = await addRepo('private-notes');
    const work = await addRepo('work-tool');
    await cliOk('repo', 'slack-wait-messages', quiet, 'false');
    const kept = await workspace('Personal thing', { repoPath: quiet });
    const sent = await workspace('Work thing', { repoPath: work });
    await endsWaiting(kept, 'Choisir une date');
    await endsWaiting(sent, 'Choisir une salle');
    await waitPost(sent);
    await sleep(800);
    assert.equal(waitPosts(kept).length, 0, 'the repo switched off never posts');
    assert.ok(isOpen(kept), 'its wait stays listed');
    // The app's switches are the same host handlers (`window.orchestra.setRepoSlackWaitMessages` / `setSlackBot`).
    await apiHandlers.setSlackBot({ waitMessages: false });
    await apiHandlers.setRepoSlackWaitMessages(quiet, true);
    await sleep(600);
    assert.equal(waitPosts(kept).length, 0, 'off for everything wins');
    await apiHandlers.setSlackBot({ waitMessages: true });
    await waitPost(kept);
  });

  test('9. after a Slack-process restart a thread still belongs to its agent and nothing is posted twice', async () => {
    const ws = await workspace('Survives the process');
    const down = await workspace('Settled while down');
    await endsWaiting(ws, 'Valider le plan');
    await endsWaiting(down, 'Valider le devis');
    const p = await waitPost(ws);
    const d = await waitPost(down);
    host.stopSlackBotHost();
    await until(() => fake.connections() === 0, 'the process gone');
    await composer(down, 'the quote is accepted');
    await until(() => !isOpen(down), 'answered in Orchestra');
    host.startSlackBotHost();
    await until(() => fake.connections() === 1 && connectedNow(), 'connected again', 30_000);
    await until(() => marks(d).length > 0, 'the wait ended meanwhile is marked');
    await sleep(900);
    assert.equal(waitPosts(ws).length, 1, 'not posted twice');
    assert.equal(marks(p).length, 0);
    await replies(p, 'the plan is fine, start');
    await until(() => turnsOf(ws).some((t) => t.text.includes('the plan is fine, start')), 'the reply at its agent');
  });

  test('12. a request that changed is said in the same thread; a bare approval written before it approves nothing', async () => {
    const ws = await workspace('Changed request');
    await endsWaiting(ws, 'Valider l’envoi du rapport');
    const p = await waitPost(ws);
    const before = turnsOf(ws).length;
    const inThread = (): string[] => notesIn(p).filter((t) => /La demande a changé : /.test(t));
    const refused = (): number => notesIn(p).filter((t) => /a changé depuis ce message/.test(t)).length;
    // Judged again with another request, the same wait: Slack refuses the first try of the update, the « ok » finds the old message.
    fake.failNext('chat.postMessage', 'internal_error');
    await endsWaiting(ws, 'Supprimer les anciennes données', { message: 'Shall I also delete the old data?' });
    await until(() => inThread().length >= 1, 'the refused update');
    await replies(p, 'ok');
    await until(() => refused() === 1, 'the early « ok » is refused');
    await until(() => fake.posts().some((x) => x.thread_ts === p.ts && x.ts && /La demande a changé/.test(x.text)), 'the update posted again');
    await sleep(300);
    const update = fake.posts().filter((x) => x.thread_ts === p.ts && x.ts && /La demande a changé/.test(x.text));
    assert.equal(update.length, 1, 'said once, in the same thread');
    assert.match(update[0].text, /Supprimer les anciennes données/);
    assert.match(update[0].text, /Shall I also delete the old data\?/);
    assert.equal(waitPosts(ws).length, 1, 'no second thread');
    // Written before the update, delivered after it: still approves nothing.
    await replies(p, 'go', OWNER, `${p.ts.split('.')[0]}.000101`);
    await until(() => refused() === 2, 'the older « go » is refused');
    await sleep(300);
    assert.equal(turnsOf(ws).length, before + 1, 'only the turn that asked again ran');
    assert.ok(isOpen(ws));
    // Judged again, unsure: nothing is posted, and « ok » still does not approve what the thread never said.
    await endsWaiting(ws, 'Archiver le dossier', { message: 'Maybe the folder should be archived.', sure: false });
    await replies(p, 'ok');
    await until(() => refused() === 3, 'the « ok » for an unsaid request is refused');
    await endsWaiting(ws, 'Supprimer les anciennes données', { message: 'Shall I also delete the old data?' });
    const asked = turnsOf(ws).length;
    await replies(p, 'ok');
    assert.deepEqual((await contextOf(ws, 'ok')).owner, [], 'the refused ones are not shown with the answer');
    await until(() => turnsOf(ws).length === asked + 1 && !isOpen(ws), 'the « ok » written after the update is the answer');
    assert.equal(marks(p).length, 0);
  });

  test('10. after a daemon restart a thread still belongs to its agent and nothing is posted twice', async () => {
    const ws = await workspace('Survives the daemon');
    const other = await workspace('The other one');
    await endsWaiting(ws, 'Choisir le fournisseur');
    await endsWaiting(other, 'Choisir la couleur');
    const p = await waitPost(ws);
    await waitPost(other);
    host.stopSlackBotHost();
    hooks.stopHooksServer();
    await until(() => fake.connections() === 0, 'the old daemon’s process gone');
    const posts = postedAll();

    const got: Turn[] = [];
    let ready = false;
    const daemon: ChildProcess = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', HERE], {
      cwd: ROOT,
      env: { ...process.env, RIG_ROLE: 'daemon', NODE_TEST_CONTEXT: undefined },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    let err = '';
    daemon.stderr!.on('data', (c) => { err += c; });
    daemon.stdout!.on('data', (c) => {
      buffer += c;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        const at = line.indexOf('RIG ');
        if (at < 0) continue;
        const msg = JSON.parse(line.slice(at + 4)) as { ready?: true; turn?: Turn };
        if (msg.ready) ready = true;
        if (msg.turn) got.push(msg.turn);
      }
    });
    try {
      await until(() => ready && fake.connections() === 1, `the restarted daemon\n${err.slice(-2000)}`, 40_000);
      await sleep(1200);
      assert.equal(postedAll(), posts, 'no wait is posted twice');
      await replies(p, 'take the second supplier');
      await until(() => got.some((t) => t.ws === ws.id && t.text.includes('take the second supplier')), 'the reply at its agent');
      assert.ok(!got.some((t) => t.ws === other.id), 'and at no other');
    } finally {
      daemon.stdin!.end();
      await new Promise((r) => daemon.once('exit', r));
    }
  });

  test('11. a colleague is never taken as the owner; a deleted workspace is never replaced', async () => {
    await startHost();
    await until(() => fake.connections() === 1 && connectedNow(), 'connected', 30_000);
    const ws = await workspace('Owner only');
    await endsWaiting(ws, 'Valider la commande');
    const p = await waitPost(ws);
    const before = turnsOf(ws).length;
    await replies(p, 'yes, order it', ALICE);
    await sleep(900);
    assert.equal(turnsOf(ws).length, before, 'a colleague’s message is not the answer');
    assert.ok(isOpen(ws));
    const count = store.workspaces.length;
    await store.removeWorkspace(ws.id);
    await replies(p, 'order it please');
    await until(() => notesIn(p).some((t) => /n’existe plus/.test(t)), 'told');
    assert.equal(store.workspaces.length, count - 1, 'no workspace started in its place');
  });

  // ---------- #1140: the same thread for the next wait, and a message written outside a thread while a wait is open ----------

  /** A clean start: the messages on (subtest 1 turns them on; these run without it), no wait open. */
  const clearWaits = async (): Promise<void> => {
    await cliOk('settings', 'set', 'slack.wait-messages', 'true');
    for (const w of waits.listHumanWaits()) await waits.settleHumanWait(w.id, 'dismissed');
    await sleep(300);
  };
  const roots = (ws: Ws): ReturnType<typeof fake.posts> => waitPosts(ws).filter((p) => !p.thread_ts);
  /** A turn started by anything but this helper ends on a new message the judge reads as `line`. */
  function nextTurnWaits(ws: Ws, line: string, o: { sure?: boolean; message?: string } = {}): { opened(): Promise<void> } {
    const message = `${o.message ?? MESSAGE}\n(tour ${++verdictN})`;
    const verdict = path.join(VERDICTS, `${verdictN}.json`);
    fs.writeFileSync(verdict, JSON.stringify({ match: message, out: { verdict: 'attend', sure: o.sure !== false, line } }));
    says.set(ws.id, message);
    holding.delete(ws.id);
    return { opened: () => until(() => !fs.existsSync(verdict) && waits.wordsWaitOf(ws.id)?.line === line, `the next wait « ${line} »`) };
  }
  let asked = 0;
  /** The CLI asks a formal question during the running turn: it stays parked until someone answers. */
  function asks(ws: Ws, question: string): { requestId: string; answered: () => Record<string, string> | undefined; interrupt: () => void } {
    const requestId = `req-${++asked}`;
    let answers: Record<string, string> | undefined;
    const input = { questions: [{ question, header: 'Format', options: [{ label: 'PDF' }, { label: 'CSV' }] }] };
    const turn = new AbortController();
    void canUseTools.get(ws.id)!('AskUserQuestion', input, { toolUseID: `tu-${asked}`, requestId, signal: turn.signal }).then((r) => {
      answers = (r as { updatedInput?: { answers?: Record<string, string> } }).updatedInput?.answers;
    });
    return { requestId, answered: () => answers, interrupt: () => turn.abort() };
  }
  /** The owner's direct message OUTSIDE a thread. */
  const writes = async (text: string): Promise<{ ts: string }> => {
    const ts = nextTs();
    await fake.deliver(fake.dm({ user: OWNER, channel: DM, text, ts }));
    return { ts };
  };
  const choicesUnder = async (held: { ts: string }): Promise<string> => {
    await until(() => notesIn(held).some((t) => /Nouvelle demande/.test(t)), 'the numbered choices');
    return notesIn(held).find((t) => /Nouvelle demande/.test(t))!;
  };
  /** A registered repo a workspace can really be started in: a git repository and a Compte. */
  async function startableRepo(): Promise<void> {
    if (store.getSlackBotSettings().defaultRepo) return;
    const dir = repoDir('startable');
    fs.mkdirSync(dir, { recursive: true });
    const git = (...args: string[]): void => void execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=Rig', '-c', 'user.email=rig@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
    const config = path.join(root, 'account-config');
    fs.mkdirSync(config, { recursive: true });
    await store.setAccounts([{ id: 'acc-1', label: 'Rig account', configDir: config }]);
    await store.addRepo({ path: dir, name: 'startable', defaultBranch: 'main', accountId: 'acc-1' } as never);
    await store.setSlackBotSettings({ ...store.getSlackBotSettings(), defaultRepo: dir });
  }
  const startedWith = (text: string): Turn[] => turns.filter((t) => !t.ws.startsWith('ws-w-') && t.text.includes(text));
  /** A second daemon process on the same home, this one's host stopped meanwhile. */
  async function inRestartedDaemon(run: (got: Turn[]) => Promise<void>): Promise<void> {
    host.stopSlackBotHost();
    hooks.stopHooksServer();
    await until(() => fake.connections() === 0, 'the old daemon’s process gone');
    const got: Turn[] = [];
    let ready = false;
    let buffer = '';
    let err = '';
    const daemon: ChildProcess = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', HERE], { cwd: ROOT, env: { ...process.env, RIG_ROLE: 'daemon', NODE_TEST_CONTEXT: undefined }, stdio: ['pipe', 'pipe', 'pipe'] });
    daemon.stderr!.on('data', (c) => { err += c; });
    daemon.stdout!.on('data', (c) => {
      buffer += c;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        const at = line.indexOf('RIG ');
        if (at < 0) continue;
        const msg = JSON.parse(line.slice(at + 4)) as { ready?: true; turn?: Turn };
        if (msg.ready) ready = true;
        if (msg.turn) got.push(msg.turn);
      }
    });
    try {
      await until(() => ready && fake.connections() === 1, `the restarted daemon\n${err.slice(-2000)}`, 40_000);
      await run(got);
    } finally {
      daemon.stdin!.end();
      await new Promise((r) => daemon.once('exit', r));
      await startHost();
      await until(() => fake.connections() === 1 && connectedNow(), 'connected again', 30_000);
    }
  }

  test('21. after an answer in the thread, the agent’s reply and its next wait are posted there', async () => {
    await clearWaits();
    const ws = await workspace('One conversation');
    await endsWaiting(ws, 'Choisir la variante');
    const p = await waitPost(ws);
    let next = nextTurnWaits(ws, 'Valider le texte', { message: 'Variant A is applied.\nShall I publish the text?' });
    await replies(p, 'take variant A');
    await next.opened();
    await until(() => notesIn(p).some((t) => /Variant A is applied\./.test(t) && !t.startsWith(`*${ws.name}* — `)), 'the agent’s reply in the thread');
    await until(() => notesIn(p).some((t) => t.startsWith(`*${ws.name}* — `) && /Valider le texte/.test(t)), 'the next wait in the same thread');
    assert.equal(roots(ws).length, 1, 'no second thread');
    // And again: the approval written after the follow-up answers it, and the third wait stays there too.
    next = nextTurnWaits(ws, 'Choisir l’image', { message: 'Published.\nWhich picture?' });
    await replies(p, 'ok');
    await next.opened();
    await until(() => notesIn(p).some((t) => t.startsWith(`*${ws.name}* — `) && /Choisir l’image/.test(t)), 'the third wait in the thread');
    assert.equal(roots(ws).length, 1);
    assert.equal(marks(p).length, 0, 'nothing reads as answered in Orchestra');
  });

  test('22. after an answer in Orchestra, the next wait opens a new thread', async () => {
    await clearWaits();
    const ws = await workspace('Back to the desk');
    await endsWaiting(ws, 'Valider le plan');
    const p = await waitPost(ws);
    const second = nextTurnWaits(ws, 'Choisir la date', { message: 'Plan noted.\nWhich date?' });
    await replies(p, 'the plan is fine');
    await second.opened();
    await until(() => waitPosts(ws).some((x) => x.thread_ts === p.ts && x.ts), 'the next wait in the thread');
    const follow = waitPosts(ws).find((x) => x.thread_ts === p.ts && x.ts)!;
    await sleep(200);
    await composer(ws, 'the 12th');
    await until(() => marks(follow).length === 1, 'the follow-up message reads answered in Orchestra');
    assert.equal(marks(p).length, 0, 'the root, answered in Slack, is untouched');
    await endsWaiting(ws, 'Signer le devis');
    await until(() => roots(ws).filter((x) => x.ts).length === 2, 'the next wait opens a new thread');
    // The same when the wait answered in Orchestra was never sent (the model was not sure of it).
    const other = await workspace('Unsent one');
    await endsWaiting(other, 'Choisir le titre');
    const q = await waitPost(other);
    const unsure = nextTurnWaits(other, 'Confirmer le format', { sure: false, message: 'Title set.\nMaybe confirm the format.' });
    await replies(q, 'the second title');
    await unsure.opened();
    await composer(other, 'PDF');
    await until(() => !isOpen(other), 'answered in Orchestra');
    await endsWaiting(other, 'Valider l’envoi');
    await until(() => roots(other).filter((x) => x.ts).length === 2, 'a new thread');
    assert.equal(waitPosts(other).filter((x) => x.thread_ts === q.ts).length, 0);

    // And when what was answered in Orchestra is a formal question, asked after a wait answered in its thread.
    startProductionHumanWaitSources();
    const formal = await workspace('Asks a question');
    await endsWaiting(formal, 'Choisir le modèle');
    const f = await waitPost(formal);
    holding.add(formal.id);
    await replies(f, 'the short one');
    await until(() => running.has(formal.id) && !isOpen(formal), 'the reply’s turn');
    const question = asks(formal, 'Which format?');
    await until(() => waits.listHumanWaits().some((w) => w.workspaceId === formal.id && w.kind === 'formal-question'), 'its row');
    assert.equal(sdk.sdkAnswerAskUserQuestion(formal.id, question.requestId, { 'Which format?': ['PDF'] }).ok, true);
    await until(() => !isOpen(formal), 'answered in Orchestra');
    finish(formal.id);
    await endsWaiting(formal, 'Valider la version finale');
    await until(() => roots(formal).filter((x) => x.ts).length === 2, 'a new thread after the question was answered in Orchestra');
    assert.equal(waitPosts(formal).filter((x) => x.thread_ts === f.ts).length, 0);
  });

  test('23. a message outside a thread while a sent wait is open starts no workspace: the bot asks with numbered choices', async () => {
    await clearWaits();
    const a = await workspace('Invoice export');
    const b = await workspace('Newsletter');
    await endsWaiting(a, 'Valider l’export');
    await waitPost(a);
    await endsWaiting(b, 'Choisir un sujet');
    await waitPost(b);
    await startableRepo();
    const [count, ran] = [store.workspaces.length, turns.length];
    const held = await writes('send the short version');
    const asked = await choicesUnder(held);
    assert.match(asked, /^1\. \*Invoice export\* — Valider l’export$/m);
    assert.match(asked, /^2\. \*Newsletter\* — Choisir un sujet$/m);
    assert.match(asked, /^3\. Nouvelle demande$/m);
    await sleep(900);
    assert.deepEqual([store.workspaces.length, turns.length], [count, ran], 'nothing started, nothing delivered');
  });

  test('24. the picked wait receives the original message; « nouvelle demande » starts the workspace with it', async () => {
    await clearWaits();
    await startableRepo();
    const a = await workspace('Stock report');
    const b = await workspace('Price list');
    await endsWaiting(a, 'Valider le rapport');
    await waitPost(a);
    await endsWaiting(b, 'Donner le taux');
    const pb = await waitPost(b);
    const before = [turnsOf(a).length, turnsOf(b).length];
    says.set(b.id, 'Rate applied, list rebuilt.');
    const held = await writes('the rate is 4 percent');
    await choicesUnder(held);
    await replies(held, '2');
    await until(() => turnsOf(b).some((t) => t.text.endsWith('the rate is 4 percent')), 'the original message at the picked agent');
    await until(() => !isOpen(b), 'its wait ended');
    await until(() => notesIn(pb).some((t) => /Rate applied/.test(t)), 'the answer in the wait’s thread');
    assert.deepEqual([turnsOf(a).length, turnsOf(b).length], [before[0], before[1] + 1]);
    assert.ok(isOpen(a));
    const count = store.workspaces.length;
    const other = await writes('prepare the quarterly figures');
    await choicesUnder(other);
    await replies(other, 'nouvelle demande');
    await until(() => startedWith('prepare the quarterly figures').length === 1, 'a workspace started with the message', 40_000);
    assert.equal(store.workspaces.length, count + 1);
    assert.equal(turnsOf(a).length, before[0], 'delivered to no wait');
    assert.ok(isOpen(a));
  });

  test('25. with no sent wait open, a message outside a thread starts a workspace as today', async () => {
    await clearWaits();
    await startableRepo();
    const unsure = await workspace('Not sent');
    await endsWaiting(unsure, 'Confirmer peut-être', { sure: false });
    await sleep(500);
    assert.ok(isOpen(unsure), 'a wait is listed, but none was sent');
    const count = store.workspaces.length;
    const m = await writes('summarise the open points');
    await until(() => startedWith('summarise the open points').length === 1, 'the start', 40_000);
    assert.equal(store.workspaces.length, count + 1);
    assert.ok(!notesIn(m).some((t) => /Nouvelle demande/.test(t)), 'no question asked');
  });

  test('26. an unreadable choice gets a hint; the held message survives a restart', async () => {
    await clearWaits();
    const ws = await workspace('Held over restart');
    await endsWaiting(ws, 'Choisir le fournisseur');
    await waitPost(ws);
    await sleep(300);
    const before = turnsOf(ws).length;
    const held = await writes('take the second supplier');
    await choicesUnder(held);
    await replies(held, 'the first one I think');
    await until(() => notesIn(held).some((t) => /numéro de 1 à 2/.test(t)), 'the hint');
    assert.equal(turnsOf(ws).length, before);
    await inRestartedDaemon(async (got) => {
      await replies(held, '1');
      await until(() => got.some((t) => t.ws === ws.id && t.text.endsWith('take the second supplier')), 'the held message, after the restart');
    });
  });

  test('27. must fail: a stray « ok » reaching an agent without a choice; a held message both delivered and started', async () => {
    await clearWaits();
    await startableRepo();
    const ws = await workspace('Delete old data');
    await endsWaiting(ws, 'Valider la suppression');
    await waitPost(ws);
    const [before, count] = [turnsOf(ws).length, store.workspaces.length];
    const stray = await writes('ok');
    await choicesUnder(stray);
    await replies(stray, 'ok');
    await until(() => notesIn(stray).some((t) => /numéro de 1 à 2/.test(t)), '« ok » is no choice');
    await sleep(600);
    assert.equal(turnsOf(ws).length, before, 'the « ok » reached no agent');
    assert.ok(isOpen(ws));
    assert.equal(store.workspaces.length, count, 'and started nothing');
    // Two choices at once, one for each way: the message goes one way.
    const twice = await writes('keep only this year');
    await choicesUnder(twice);
    await Promise.all([replies(twice, '1'), replies(twice, 'nouvelle demande')]);
    await until(() => turnsOf(ws).length > before || startedWith('keep only this year').length > 0, 'one way taken', 40_000);
    await sleep(4000);
    const delivered = turnsOf(ws).filter((t) => t.text.endsWith('keep only this year')).length;
    const started = store.workspaces.length - count;
    assert.equal(delivered + started, 1, `delivered ${delivered}, started ${started}`);
  });

  test('28. a mention at the top of a channel is held too: numbers there, the names in the direct messages', async () => {
    await clearWaits();
    await startableRepo();
    const a = await workspace('Secret audit');
    const b = await workspace('Private offer');
    await endsWaiting(a, 'Valider l’audit');
    await waitPost(a);
    await endsWaiting(b, 'Choisir le prix');
    await waitPost(b);
    const count = store.workspaces.length;
    const inChannel = (ts: string): string[] => fake.posts().filter((p) => p.channel === CHAN && p.thread_ts === ts).map((p) => p.text);
    const namedLists = (): ReturnType<typeof fake.posts> => fake.posts().filter((p) => p.channel === OWNER && !p.thread_ts && p.ts && /Nouvelle demande/.test(p.text));
    const mentions = async (text: string): Promise<{ ts: string; list: { ts: string; text: string } }> => {
      const ts = nextTs();
      const lists = namedLists().length;
      await fake.deliver(fake.mention({ user: OWNER, channel: CHAN, text: `<@U0BOT> ${text}`, ts }));
      await until(() => inChannel(ts).length === 1 && namedLists().length === lists + 1, 'the choices and the named list');
      await sleep(200); // main records the list's thread when the process answers
      return { ts, list: namedLists()[lists] as { ts: string; text: string } };
    };
    const first = await mentions('the price is 12');
    assert.match(inChannel(first.ts)[0], /^1\. Attente 1\n2\. Attente 2\n3\. Nouvelle demande$/m);
    assert.doesNotMatch(inChannel(first.ts)[0], /Secret audit|Private offer|Valider|Choisir/, 'nothing named where colleagues read');
    assert.match(first.list.text, /^1\. \*Secret audit\* — Valider l’audit$/m);
    await sleep(500);
    assert.equal(store.workspaces.length, count, 'nothing started');
    const before = [turnsOf(a).length, turnsOf(b).length];
    // A plain reply under the mention, no mention of the bot.
    await fake.deliver(fake.channelMessage({ user: OWNER, channel: CHAN, text: '2', ts: nextTs(), threadTs: first.ts }));
    await until(() => turnsOf(b).some((t) => t.text.endsWith('the price is 12')), 'the held mention at the picked agent');
    await until(() => !isOpen(b), 'its wait ended');
    assert.deepEqual([turnsOf(a).length, turnsOf(b).length], [before[0], before[1] + 1]);
    // The choice may be written under the named list instead.
    const second = await mentions('look at the logs');
    await replies(second.list, 'nouvelle demande');
    await until(() => startedWith('look at the logs').length === 1, 'the start', 40_000);
    assert.equal(store.workspaces.length, count + 1);
    assert.equal(turnsOf(a).length, before[0], 'delivered to no wait');
    assert.ok(isOpen(a));
  });

  test('29. a question a listening agent asked in the direct messages is a wait sent: « oui » outside its thread is held', async () => {
    await clearWaits();
    await startableRepo();
    const ws = await workspace('Listening agent');
    const env = { ORCHESTRA_WS_ID: ws.id, ORCHESTRA_SESSION_KEY: ws.key };
    const opened = await cli(['slack', 'open', `https://team.slack.com/archives/${CHAN}/p1700900000000100`, '--await', ALICE], env);
    assert.equal(opened.code, 0, opened.err || opened.out);
    await until(() => running.has(ws.id), 'its turn');
    const question = asks(ws, 'Ship the draft?');
    await waitPost(ws);
    const count = store.workspaces.length;
    const held = await writes('oui');
    const list = await choicesUnder(held);
    assert.match(list, /^1\. \*Listening agent\* — Ship the draft\?$/m);
    await sleep(600);
    assert.equal(store.workspaces.length, count, 'no workspace started');
    assert.equal(question.answered(), undefined, 'and nothing answered');
    await replies(held, '1');
    await until(() => question.answered() !== undefined, 'the picked question takes the held message');
    // The turn's reply and the next wait are said in the thread the question was answered in.
    const asking = waitPosts(ws).find((p) => /Ship the draft\?/.test(p.text) && p.ts)!;
    says.set(ws.id, 'Draft shipped.');
    holding.delete(ws.id);
    finish(ws.id);
    await until(() => notesIn(asking).some((t) => /Draft shipped\./.test(t)), 'the agent’s reply in the question thread');
    await endsWaiting(ws, 'Confirmer la diffusion');
    await until(() => notesIn(asking).some((t) => /Confirmer la diffusion/.test(t)), 'the next wait there too');
    assert.equal(roots(ws).filter((x) => x.ts).length, 1, 'no other thread');
    // « 1 » now answers THAT wait, not the question answered in this thread a moment ago.
    const ran = turnsOf(ws).length;
    await replies(asking, '1');
    await until(() => turnsOf(ws).length === ran + 1 && !isOpen(ws), 'the reply at the agent, its wait ended');
    assert.ok(!notesIn(asking).some((t) => /déjà reçu une réponse|déjà réglée/.test(t)), 'not read as a late duplicate');
    // A question that died with its turn is no sent wait: nothing is held.
    await clearWaits();
    holding.add(ws.id);
    await sdk.sdkSend(ws.id, 'go on');
    await until(() => running.has(ws.id), 'another turn');
    const dead = asks(ws, 'Still there?');
    await until(() => fake.posts().some((p) => /Still there\?/.test(p.text) && p.ts), 'posted');
    dead.interrupt(); // Stop in Orchestra
    await sleep(400);
    const after = store.workspaces.length;
    const free = await writes('prepare the figures');
    await until(() => startedWith('prepare the figures').length === 1, 'the start', 40_000);
    assert.equal(store.workspaces.length, after + 1);
    assert.ok(!notesIn(free).some((t) => /Nouvelle demande/.test(t)), 'no question asked');
  });

  test('30. a question that died with its turn never hides the live one asked after it in the same thread', async () => {
    await clearWaits();
    await startableRepo();
    const ws = await workspace('One thread only', { slackFilLie: true });
    recordLinkedThread(linkedThreadKey({ team: TEAM, channel: DM, threadTs: '1700000900.000100' }), ws.id);
    const posted = (re: RegExp): boolean => fake.posts().some((p) => re.test(p.text) && !!p.ts);
    const dead = asks(ws, 'First choice?');
    await until(() => posted(/First choice\?/), 'the first question');
    dead.interrupt();
    await sleep(300);
    finish(ws.id);
    await sleep(300);
    holding.add(ws.id);
    await sdk.sdkSend(ws.id, 'go on');
    await until(() => running.has(ws.id), 'a later turn');
    const live = asks(ws, 'Second choice?');
    await until(() => posted(/Second choice\?/), 'the second question');
    const count = store.workspaces.length;
    const held = await writes('2');
    const list = await choicesUnder(held);
    assert.match(list, /^1\. \*One thread only\* — Second choice\?$/m);
    assert.equal(store.workspaces.length, count, 'no workspace started');
    await replies(held, '1');
    await until(() => live.answered() !== undefined, 'the live question takes it');
  });
}
