// #1213 criteria 1-4: a conversation the real CLI recorded with in-flight messages, REOPENED — the product's `sdkHistory` over it,
// then the desktop (renderer store + render items + row components) and the phone (its server-side projection + its page script).
// Criteria 5-6 need a live CLI: scripts/session-budget/inflight.mjs (`pnpm run test:inflight-history`).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire, register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AgentEvent } from '../shared/types.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURE = path.join(ROOT, 'src', 'shared', 'fixtures', 'inflight-transcript.jsonl');
const lines = fs.readFileSync(FIXTURE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'inflight-history-'));
const outfile = path.join(ROOT, 'node_modules', '.cache', `inflight-rows-${process.pid}.mjs`);
process.env.HOME = path.join(scratch, 'home');
process.env.ORCHESTRA_HOME = path.join(scratch, 'orchestra');
process.env.CLAUDE_CONFIG_DIR = path.join(scratch, 'home', '.claude');

/** What a human or an agent sent, in the order the agent read it. `opener` = it opened a turn (rewind target). */
const SENT = [
  { text: 'OPENING-0 say hello.', opener: true },
  { text: 'OPENING-A run the slow command.', opener: true },
  { text: 'IN-FLIGHT-ONE use tabs, not spaces.' },
  { text: 'IN-FLIGHT-TWO the schema changed, re-read it.', agent: 'coordinator' },
  { text: 'IN-FLIGHT-THREE look at this screenshot.', image: true },
  { text: 'TOO-LATE one more thing.', opener: true },
  { text: 'MERGED-ONE typed by the human.', opener: true },
  { text: 'MERGED-TWO from the coordinator.', agent: 'coordinator' },
  { text: 'MERGED-THREE with a screenshot.', image: true },
  { text: 'OPENING-D run the long command.', opener: true },
  { text: 'URGENT-NOW stop and answer me.', opener: true },
] as { text: string; opener?: boolean; agent?: string; image?: boolean }[];

/** The one sent message a row holds — fails when it holds two, so « exactly once » is about rows. */
const sentIn = (row: string): string | undefined => {
  const held = SENT.filter((s) => row.includes(s.text));
  assert.ok(held.length <= 1, `two messages in one row: ${row.slice(0, 200)}`);
  return held[0]?.text;
};

/** The second capture (`--joined`): an array send, messages kept across an interrupt, one taken back between two merged ones. */
const JOINED = path.join(ROOT, 'src', 'shared', 'fixtures', 'inflight-joined-transcript.jsonl');
const SENT_JOINED: { text: string; agent?: string }[] = [
  { text: 'OPENING-J run the slow command.' }, { text: 'JOINED-ONE plain.' }, { text: 'JOINED-TWO with its screenshot.' },
  { text: 'OPENING-K run the long command.' }, { text: 'KEPT-ONE first.' }, { text: 'KEPT-TWO' }, { text: 'OPENING-L answer in words.' },
  { text: 'LEFT-ONE from the coordinator.', agent: 'coordinator' }, { text: 'LEFT-TWO typed by the human.' },
];

type View = { desktop: string[]; phone: El[] };
let opened: Promise<View & { joined: View }> | undefined;
const reopen = () => (opened ??= open());

async function open(): Promise<View & { joined: View }> {
  register(pathToFileURL(path.join(ROOT, 'scripts', '.r2-resolve-hook.mjs')).href, pathToFileURL(`${ROOT}/scripts/`));
  const { initPlatform } = await import('./platform/index.ts');
  initPlatform({
    kind: 'headless-inflight-test',
    broadcast: () => {}, broadcastPtyData: () => {}, canBroadcast: () => true, isFocused: () => false, hasAttachedUi: () => false,
    notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
    openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
    getUserDataDir: () => scratch, getLogsDir: () => path.join(scratch, 'logs'), getAppVersion: () => '0.0.0-test',
    getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s: string) => s, decryptString: (s: string) => s,
  } as never);
  const { store } = await import('./store.ts');
  const sdk = await import('./agent-sdk.ts');
  const { mangleProjectDir } = await import('./workspaces.ts');
  const { getMobileConversation } = await import('./acces-mobile-feed.ts');
  const { CONVERSATION_JS } = await import('../acces-mobile/conversation.ts');

  // Each captured transcript, as the conversation of one workspace.
  await store.load();
  const plant = async (id: string, fixture: string) => {
    const worktree = path.join(scratch, `repo-${id}`);
    fs.mkdirSync(worktree, { recursive: true });
    const sessionId = JSON.parse(fs.readFileSync(fixture, 'utf8').split('\n').find((l) => l.includes('"sessionId"'))!).sessionId;
    const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', mangleProjectDir(worktree));
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(fixture, path.join(dir, `${sessionId}.jsonl`));
    await store.upsertWorkspace({ id, name: id, kind: 'scratch', repoPath: '', worktreePath: worktree, status: 'idle', createdAt: Date.now(), hasInput: true, sdkSessionId: sessionId } as never);
  };
  await plant('w1', FIXTURE);
  await plant('w2', JOINED);

  // Desktop: esbuild comes with vite; React and the other packages stay external.
  const require = createRequire(import.meta.url);
  const esbuild = createRequire(require.resolve('vite/package.json'))('esbuild');
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/renderer/components/agent/__smoke__/transcript-rows.tsx')],
    outfile, bundle: true, format: 'esm', platform: 'node', jsx: 'automatic', packages: 'external',
    loader: { '.css': 'empty' }, logLevel: 'error',
  });
  // The preload bridge is the one boundary the renderer store touches on import: every method a no-op subscription.
  Object.assign(globalThis, { window: Object.assign(new EventTarget(), { orchestra: new Proxy({}, { get: () => () => () => {} }) }) });
  // A renderer module starts a refresh interval on import; unref'd so the test process can exit.
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = ((f: () => void, ms?: number) => realInterval(f, ms).unref()) as typeof setInterval;
  const { transcriptRows } = await import(pathToFileURL(outfile).href);
  globalThis.setInterval = realInterval;
  // Phone: the page script, reading what main projects for it.
  const view = async (id: string): Promise<View> => {
    const history: AgentEvent[] = await sdk.sdkHistory(id);
    return { desktop: transcriptRows(id, history), phone: await renderPhone(CONVERSATION_JS, id, await getMobileConversation(id)) };
  };
  return { ...(await view('w1')), joined: await view('w2') };
}

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.rmSync(outfile, { force: true });
});

test('1. the fixture is a transcript of the real CLI: several in-flight messages in one turn, one that came too late and opened the next', () => {
  const opening = lines.findIndex((e) => e.type === 'user' && String(e.message.content).startsWith('OPENING-A'));
  const late = lines.findIndex((e) => e.type === 'user' && String(e.message.content).startsWith('TOO-LATE'));
  assert.ok(opening > 0 && late > opening);
  assert.ok(lines.filter((e) => e.type === 'user').every((e) => e.entrypoint === 'sdk-ts' && /^\d+\.\d+\.\d+$/.test(e.version)), 'the CLI\'s own envelope');
  const turn = lines.slice(opening, late);
  const sent = turn.filter((e) => e.attachment?.type === 'queued_command' && e.attachment.commandMode === 'prompt').map((e) => e.attachment.source_uuid);
  assert.equal(sent.length, 3);
  const absorbed = turn.filter((e) => e.type === 'queue-operation' && e.reason === 'absorbed_mid_turn').map((e) => e.commandUuid);
  assert.ok(sent.every((u) => u && absorbed.includes(u)), 'the CLI says it read them during the turn');
  assert.equal(lines[late].type, 'user', 'the late one is an ordinary user line');
  assert.ok(lines.some((e) => e.mergedSendUuids?.length === 2), 'and several late ones were merged into one line');
});

test('2. reopened, every message shows exactly once, in reading order, with its sender, on the desktop and on the phone', async () => {
  const { desktop, phone } = await reopen();
  const desk = desktop.flatMap((row) => (sentIn(row) ? [{ row, text: sentIn(row)! }] : []));
  assert.deepEqual(desk.map((r) => r.text), SENT.map((s) => s.text));
  const onPhone = phone.filter((n) => n.dataset.kind === 'user').map((n) => ({ node: n, text: sentIn(n.textContent)! }));
  assert.deepEqual(onPhone.map((r) => r.text), SENT.map((s) => s.text));
  for (const [i, s] of SENT.entries()) {
    const { row } = desk[i];
    const { node } = onPhone[i];
    if (s.agent) {
      assert.match(row, /av-peer-run/, `desktop: ${s.text} is an agent row`);
      assert.ok(row.includes(s.agent), `desktop: ${s.text} names its agent`);
      assert.ok(node.has('peer-row') && !node.has('user') && node.textContent.includes(s.agent), `phone: ${s.text} is an agent row`);
    } else {
      assert.match(row, /av-message-user/, `desktop: ${s.text} is a human bubble`);
      assert.ok(node.has('msg') && node.has('user'), `phone: ${s.text} is a human bubble`);
    }
    if (s.image) {
      assert.match(row, /av-message-image/, `desktop: ${s.text} keeps its image`);
      assert.match(node.textContent, /image/i, `phone: ${s.text} says it carries an image`);
    }
  }
});

test('2. (merged and joined shapes) a line holding several messages shows each once with its sender; a taken-back one is absent', async () => {
  const { joined } = await reopen();
  const held = (text: string) => SENT_JOINED.filter((s) => text.includes(s.text)).map((s) => s.text);
  const rows = joined.desktop.filter((r) => held(r).length);
  const onPhone = joined.phone.filter((n) => n.dataset.kind === 'user');
  assert.deepEqual(rows.flatMap(held), SENT_JOINED.map((s) => s.text), 'desktop: once each, one per row, in order');
  assert.equal(rows.length, SENT_JOINED.length);
  assert.deepEqual(onPhone.flatMap((n) => held(n.textContent)), SENT_JOINED.map((s) => s.text), 'phone');
  assert.equal(onPhone.length, SENT_JOINED.length);
  for (const [i, s] of SENT_JOINED.entries()) {
    assert.equal(rows[i].includes('av-peer-run'), !!s.agent, `desktop sender: ${s.text}`);
    assert.equal(onPhone[i].has('peer-row'), !!s.agent, `phone sender: ${s.text}`);
  }
  assert.ok(![...joined.desktop, ...joined.phone.map((n) => n.textContent)].some((r) => r.includes('TAKEN-BACK')));
});

test('3. the CLI\'s queue bookkeeping lines and task notices make no extra bubble', async () => {
  assert.ok(lines.filter((e) => e.type === 'queue-operation').length > 10, 'control: the fixture holds queue lines');
  assert.equal(lines.filter((e) => e.attachment?.commandMode === 'task-notification').length, 1, 'control: a notice read during a turn');
  assert.ok(lines.some((e) => e.type === 'user' && e.origin?.kind === 'task-notification'), 'control: a notice that opened a turn');
  const { desktop, phone } = await reopen();
  const humans = SENT.filter((s) => !s.agent).length;
  assert.equal(desktop.filter((r) => r.includes('av-message-user')).length, humans, 'desktop human bubbles');
  assert.equal(desktop.filter((r) => r.includes('av-peer-run')).length, SENT.length - humans, 'desktop agent rows');
  assert.equal(phone.filter((n) => n.dataset.kind === 'user').length, SENT.length, 'phone');
  assert.ok(![...desktop, ...phone.map((n) => n.textContent)].some((r) => r.includes('<task-notification>') || r.includes('&lt;task-notification')), 'no raw notice anywhere');
});

test('4. an in-flight message has no Rewind and no « resume from here »; the message that opened the turn keeps both', async () => {
  const { desktop, phone } = await reopen();
  const desk = desktop.filter((row) => sentIn(row));
  for (const [i, s] of SENT.entries()) {
    // The very first turn has no resume-from-here (nothing before it to fork) — unchanged behaviour.
    assert.deepEqual([desk[i].includes('av-rewind-btn'), desk[i].includes('av-fork-btn')], [!!s.opener, !!s.opener && i > 0], `desktop: ${s.text}`);
  }
  // Phone: the ↺ button follows the message it rewinds (the phone has no resume-from-here).
  const after = phone.map((n, i) => ({ n, next: phone[i + 1] })).filter((x) => x.n.dataset.kind === 'user');
  assert.deepEqual(after.map((x) => !!x.next?.has('msg-rw')), SENT.map((s) => !!s.opener));
});

// ── the phone's page script over a fake DOM (what conversation-control.test.ts does) ────────────────────────────────

class El {
  className = '';
  dataset: Record<string, string> = {};
  children: El[] = [];
  hidden = false;
  value = '';
  type = '';
  disabled = false;
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  private own = '';
  parentNode: El | null = null;
  tag: string;
  constructor(tag = 'div') { this.tag = tag; }
  get textContent(): string { return this.own + this.children.map((c) => c.textContent).join(' '); }
  set textContent(v: string) { this.own = String(v); this.children = []; }
  appendChild(c: El): El { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c: El): El { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  setAttribute(k: string, v: string): void { this.attrs[k] = v; }
  addEventListener(): void {}
  dispatchEvent(): void {}
  has(c: string): boolean { return this.className.split(/\s+/).includes(c); }
  querySelectorAll(sel: string): El[] {
    const out: El[] = [];
    const walk = (e: El) => e.children.forEach((c) => { if (sel.startsWith('.') ? c.has(sel.slice(1)) : c.tag === sel) out.push(c); walk(c); });
    walk(this);
    return out;
  }
  querySelector(sel: string): El | null { return this.querySelectorAll(sel)[0] ?? null; }
}

/** The rows of the conversation list after the page script opened the workspace on `projection`. */
async function renderPhone(script: string, id: string, projection: unknown): Promise<El[]> {
  const root = new El();
  const sandbox: Record<string, unknown> = {
    window: {},
    document: {
      getElementById: (n: string) => (n === 'conv' ? root : new El()),
      createElement: (t: string) => new El(t),
      createTextNode: (t: string) => { const e = new El('#text'); e.textContent = t; return e; },
      createDocumentFragment: () => new El('#frag'),
      addEventListener() {},
      scrollingElement: { scrollTop: 0, scrollHeight: 100, clientHeight: 100 },
      hidden: false,
    },
    localStorage: { getItem: () => 't'.repeat(43), setItem() {} },
    location: { hash: `#w=${id}` },
    Event: class { type: string; constructor(t: string) { this.type = t; } },
    setTimeout: (f: () => void) => setImmediate(f), clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    AbortController, TextDecoder, Date, Math,
    fetch: (url: string) => (url.startsWith('/api/conversation') ? Promise.resolve({ ok: true, status: 200, json: async () => projection }) : new Promise(() => {})),
  };
  vm.runInNewContext(script, sandbox);
  (sandbox.window as { OrchestraConversation: { open(id: string, row: unknown, n: number): void } }).OrchestraConversation.open(id, { name: id }, 0);
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  return root.querySelector('.conv-lines')!.children;
}
