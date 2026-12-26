// #1079 — the écoutes as the views get them, on the real chain: the REAL CLI (`orchestra slack open`) → hooks socket → host (`startSlackBotHost`) → the REAL Slack
// process against a FAKE Slack → main's real routes and store → the pushes and host methods of `apiHandlers`; only the SDK's `query` is replaced.
// Run by slack-listening-views-criteria.test.ts under scripts/.r2-register.mjs. All names, ids and messages are invented (public repo).

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { SlackListeningSnapshot } from '../shared/slack-listening-view.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoute-views-'));
for (const k of Object.keys(process.env)) if (k.startsWith('ORCHESTRA_')) delete process.env[k];
process.env.ORCHESTRA_HOME = path.join(root, '.orchestra');
process.env.HOME = root;
process.env.XDG_RUNTIME_DIR = root;
process.env.DOCKER_HOST = 'unix:///nonexistent-docker.sock';
fs.mkdirSync(process.env.ORCHESTRA_HOME, { recursive: true });

const { startFakeSlack } = await import('../slack-bot/fake-slack.ts');
const TOKENS = { bot: 'xoxb-1111-fake-bot-token-AAAA', app: 'xapp-1-fake-app-token-BBBB' };
const fake = await startFakeSlack(TOKENS);
process.env.ORCHESTRA_SLACK_API_BASE = fake.apiBase;

const pushes: SlackListeningSnapshot[] = [];
const { initPlatform } = await import('./platform/index.ts');
initPlatform({
  kind: 'headless-ecoute-views-test', broadcast: (channel: string, s: unknown) => { if (channel === 'slack:ecoutes') pushes.push(s as SlackListeningSnapshot); },
  broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => root, getLogsDir: () => `${root}/logs`, getAppVersion: () => '0.0.0-test', getAppMetrics: () => [],
  isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8'),
} as never);
const { store } = await import('./store.ts');
await (store as unknown as { load?: () => Promise<void> }).load?.();
const sdk = await import('./agent-sdk.ts');
const host = await import('./slack-host.ts');
const hooks = await import('./hooks-server.ts');
const { apiHandlers } = await import('./api-handlers.ts');
const { setSlackToken } = await import('./secrets.ts');
const { registerSessionKey } = await import('./session-identity-host.ts');
const { buildRenderItems } = await import('../shared/agent-render-items.ts');
const { channelNames, wakePlace } = await import('../shared/slack-listening-view.ts');

const OWNER = 'U0OWNER01';
const ALICE = 'U0ALICE01';
const BOB = 'U0BOB0001';
const CHAN = 'C0CHANNEL1';
const LINK = `https://team.slack.com/archives/${CHAN}/p1700000000000100`;

const turns: string[] = [];
sdk.__setQueryFactoryForTests((({ prompt }: { prompt: AsyncIterable<{ message?: { content?: unknown } }> }) => {
  const out: unknown[] = [{ type: 'system', subtype: 'init', session_id: 's-1', tools: [], slash_commands: [] }];
  let notify: (() => void) | null = null;
  let closed = false;
  void (async () => {
    for await (const m of prompt) {
      const content = m.message?.content;
      turns.push(typeof content === 'string' ? content : JSON.stringify(content));
      setTimeout(() => { out.push({ type: 'result', subtype: 'success', session_id: 's-1', is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, result: 'done' }); notify?.(); }, 20);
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
    interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, applyFlagSettings: async () => {},
    mcpServerStatus: async () => [], supportedCommands: async () => [], supportedModels: async () => [],
    getContextUsage: async () => { await new Promise(() => {}); },
  };
}) as never);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, what: string, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};
const last = (): SlackListeningSnapshot | undefined => pushes[pushes.length - 1];

let n = 0;
async function workspace(label: string): Promise<{ id: string; key: string }> {
  const id = `ws-${label}-${++n}`;
  const dir = path.join(root, 'trees', id);
  fs.mkdirSync(dir, { recursive: true });
  await store.upsertWorkspace({ id, name: label, branch: label, kind: 'scratch', repoPath: '', worktreePath: dir, status: 'idle', createdAt: Date.now(), hasInput: false } as never);
  registerSessionKey(id, `key-${id}`);
  return { id, key: `key-${id}` };
}

const cli = (ws: { id: string; key: string }, argv: string[]): Promise<{ code: number; out: string; err: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--input-type=module', '-e', "const { runCli } = await import('./src/cli/index.ts'); await runCli(process.argv.slice(1));", '--', ...argv], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, HOME: root, ORCHESTRA_HOME: process.env.ORCHESTRA_HOME, XDG_RUNTIME_DIR: root, ORCHESTRA_SOCK: hooks.getHookSocketPath()!, ORCHESTRA_WS_ID: ws.id, ORCHESTRA_SESSION_KEY: ws.key, ORCHESTRA_NO_AUTOSTART: '1' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
  });

async function open(ws: { id: string; key: string }, ...people: string[]): Promise<string> {
  const r = await cli(ws, ['slack', 'open', LINK, ...people.flatMap((p) => ['--await', p])]);
  assert.equal(r.code, 0, r.err || r.out);
  return /^listening (\S+)/.exec(r.out)![1];
}
const connected = (): Promise<void> => until(() => fake.connections() === 1 && host.slackBotView().health.state === 'connected', 'the Slack process to connect', 25_000);

before(async () => {
  await store.setSlackBotSettings({ enabled: true, slackUserId: OWNER, defaultRepo: '', waitDelayMin: 0, quietStart: '00:00', quietEnd: '00:00' });
  await setSlackToken('bot', TOKENS.bot);
  await setSlackToken('app', TOKENS.app);
  fake.setChannelName(CHAN, 'produit');
  fake.setUsers([
    { id: OWNER, name: 'olive', profile: { display_name: 'Olive' } },
    { id: ALICE, name: 'alice.martin', real_name: 'Alice Martin', profile: { display_name: 'Alice' } },
    { id: BOB, name: 'bob.durand', real_name: 'Bob Durand', profile: { display_name: 'Bob' } },
  ]);
  await hooks.startHooksServer();
  host.setSlackBotScriptForTest(path.join(ROOT, 'src/slack-bot/index.ts'), ['--experimental-strip-types', '--disable-warning=ExperimentalWarning']);
  host.startSlackBotHost();
  await connected();
});

after(async () => {
  host.stopSlackBotHost();
  hooks.stopHooksServer();
  await fake.close().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

// A failed test must not leave écoutes the next one counts.
beforeEach(async () => {
  for (const e of (await apiHandlers.slackEcoutes()).ecoutes) await apiHandlers.stopSlackEcoute(e.id);
});

test('5. Stop closes the écoute on the host and every view follows', async () => {
  const a = await workspace('one');
  const b = await workspace('two');
  const ea = await open(a, ALICE);
  const eb = await open(b, BOB);
  await until(() => last()?.ecoutes.length === 2, 'both pushed');
  const rev = last()!.rev;
  assert.equal(await apiHandlers.stopSlackEcoute(ea), true);
  assert.deepEqual(last()!.ecoutes.map((e) => e.id), [eb], 'pushed to the views');
  assert.ok(last()!.rev > rev);
  assert.deepEqual((await apiHandlers.slackEcoutes()).ecoutes.map((e) => e.id), [eb], 'a view that pulls');
  assert.match((await cli(a, ['slack', 'list'])).out, /no open écoute/, 'the agent no longer listens');
  assert.equal(await apiHandlers.stopSlackEcoute(ea), false, 'already closed');
  assert.equal((await cli(b, ['slack', 'close', eb])).code, 0);
  await until(() => last()!.ecoutes.length === 0, 'a close by the agent follows too');
});

test('7. a turn started by an écoute shows the Slack message that started it in the conversation', async () => {
  const a = await workspace('woken');
  const id = await open(a, ALICE);
  await until(() => last()?.ecoutes[0]?.channelName === '#produit', 'the named push');
  await fake.deliver(fake.channelMessage({ user: ALICE, channel: CHAN, text: 'c’est bon, la clé est dans le coffre', ts: '1700000001.000200', threadTs: '1700000000.000100' }));
  await until(() => turns.length === 1, 'the wake turn');
  const [item] = buildRenderItems([{ id: 'u1', role: 'user', text: turns[0], at: Date.now() }]);
  assert.equal(item.kind, 'slack-ecoute');
  const m = item.kind === 'slack-ecoute' ? item.messages[0] : undefined;
  assert.deepEqual([m?.author, m?.text], ['Alice', 'c’est bon, la clé est dans le coffre']);
  assert.deepEqual(wakePlace(m!.place, channelNames({}, last()!)), { text: 'un fil de #produit', link: LINK });
  await apiHandlers.stopSlackEcoute(id);
});

test('9. an écoute opened by the agent reaches every view with who, the channel name Slack gives and since when', async () => {
  const a = await workspace('seen');
  const from = Date.now();
  const id = await open(a, ALICE, BOB);
  await until(() => last()?.ecoutes[0]?.channelName === '#produit', 'the named push');
  const s = last()!;
  assert.equal(s.down, false);
  assert.deepEqual([s.ecoutes[0].workspaceId, s.ecoutes[0].awaited.map((x) => x.name)], [a.id, ['Alice', 'Bob']]);
  assert.ok(s.ecoutes[0].openedAt >= from);
  assert.equal((await apiHandlers.slackEcoutes()).rev, s.rev, 'a pull with nothing new keeps the rev');
  await apiHandlers.stopSlackEcoute(id);
});

// Last: it takes the fake Slack down.
test('6. when Slack is disconnected every view reads down, the écoute staying open', async () => {
  const a = await workspace('down');
  const id = await open(a, ALICE);
  await until(() => last()?.down === false && last()!.ecoutes.length === 1, 'the green push');
  await fake.close();
  await until(() => last()!.down === true, 'the red push', 20_000);
  assert.deepEqual(last()!.ecoutes.map((e) => e.id), [id]);
});
