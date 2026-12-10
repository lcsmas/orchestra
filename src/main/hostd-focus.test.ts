import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAttachServer, type AttachServer } from './hostd-server.ts';
import { attachHostdClient, type HostdClient } from './hostd-client.ts';
import { buildHostMethods } from './hostd-methods.ts';

// #842 (B2b) — one test per acceptance criterion, driven through the REAL activity.ts (`applyAgentEvent`: the spool's stop / notify), the REAL api-handlers
// table (`setActiveWorkspace`, which also configures the focus singleton with the real repo sync) and the REAL hostd-focus module, wired as the daemon wires
// them: platform.broadcast fans to the attached client; the app side (`bindHostdFocusClient`) talks to the daemon through a call table. Bundled in-process with
// electron stubbed (as bus-pane.test.ts) and `repo-sync` replaced by a counter (a real sync would fetch repos). Criterion 5 = scripts/hostd-focus-mutants.mjs:
// each mutant breaks ONE rule of the sources and THIS file must go red.

const repoRoot = path.resolve(import.meta.dirname, '../..');
type Fn = (...a: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Bundle {
  applyAgentEvent: Fn;
  store: { upsertWorkspace: Fn; getWorkspace: Fn; load: Fn };
  initPlatform: Fn;
  onBroadcast: Fn;
  METHOD_IPC_CHANNELS: Record<string, string>;
  apiHandlers: Record<string, Fn>;
  hostdFocus: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}
interface Notif { wsId: string; kind: string; title: string; body: string }

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'hostd-focus-'));
const bundles: string[] = [];
after(() => {
  for (const b of bundles) rmSync(b, { force: true });
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function loadBundle(dir: string): Promise<Bundle> {
  const rq = createRequire(path.join(repoRoot, 'package.json'));
  let esbuild: { build: (o: unknown) => Promise<unknown> };
  try {
    esbuild = rq('esbuild');
  } catch {
    const hit = globSync(path.join(repoRoot, 'node_modules/.pnpm/esbuild@*/node_modules/esbuild'));
    if (!hit.length) throw new Error('esbuild not resolvable — run `pnpm install` (a skip would be a false green)');
    esbuild = rq(hit[0]);
  }
  const src = (f: string): string => JSON.stringify(path.join(repoRoot, 'src/main', f));
  const entry = path.join(dir, 'entry.ts');
  writeFileSync(
    entry,
    `export { applyAgentEvent } from ${src('activity.ts')};\nexport { store } from ${src('store.ts')};\n` +
      `export { initPlatform, onBroadcast } from ${src('platform/index.ts')};\nexport * as hostdFocus from ${src('hostd-focus.ts')};\nexport { apiHandlers, METHOD_IPC_CHANNELS } from ${src('api-handlers.ts')};\n`,
  );
  const syncStub = path.join(dir, 'repo-sync-stub.ts');
  writeFileSync(
    syncStub,
    `export async function syncAllRepos(): Promise<void> { (globalThis as any).__syncAllRepos = ((globalThis as any).__syncAllRepos ?? 0) + 1; }\n` +
      `export async function primeLocalSyncStates(): Promise<void> {}\nexport function snapshotSyncStates(): unknown[] { return []; }\nexport async function syncOneRepo(): Promise<void> {}\n`,
  );
  const cacheDir = path.join(repoRoot, 'node_modules', '.cache');
  mkdirSync(cacheDir, { recursive: true });
  const bundle = path.join(cacheDir, `hostd-focus-${path.basename(dir)}.cjs`);
  bundles.push(bundle);
  await esbuild.build({
    entryPoints: [entry],
    outfile: bundle,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    external: ['electron', 'better-sqlite3', 'node-pty'],
    logLevel: 'silent',
    plugins: [{ name: 'repo-sync-counter', setup: (b: { onResolve: Fn }) => b.onResolve({ filter: /(^|\/)repo-sync(\.ts)?$/ }, () => ({ path: syncStub })) }],
  });
  const req = createRequire(bundle);
  const noop = (): void => {};
  const any: object = new Proxy(function () {}, { get: () => noop, apply: () => undefined });
  const eid = req.resolve('electron');
  req.cache[eid] = { id: eid, filename: eid, loaded: true, exports: new Proxy({}, { get: (_t, k) => (k === 'app' ? { getPath: () => dir, on: noop } : any) }) } as unknown as NodeModule;
  return req(bundle) as Bundle;
}

interface Client {
  calls: [string, unknown[]][];
  /** Click the i-th toast the app showed. */
  click(i: number): void;
  /** The app quits / loses its socket for good. */
  detach(): void;
  /** Re-deliver the i-th `hostd:notify` push to the app's handlers (a duplicated delivery). */
  redeliver(i: number): void;
  /** The renderer opens a workspace: the app's forwarder tells the daemon (and remembers it for a re-attach), as index.ts' `workspaces:setActive` handler does. */
  open(id: string | null): Promise<void>;
  /** The daemon restarts: its attach socket goes away and comes back; the SAME app binding reconnects by itself (hostd-client's backoff). */
  restartDaemon(): Promise<void>;
}
interface Rig {
  m: Bundle;
  shown: Notif[];
  renderer: [string, unknown[]][];
  syncs(): number;
  win: { focused: boolean; revealed: number; focus(v: boolean): void };
  /** `beforeBind` runs after the socket is attached and before the app binds its push listeners (the first attach's window). */
  attach(beforeBind?: () => Promise<void>): Promise<Client>;
  ws(id: string): Promise<void>;
  finish(id: string): void;
  question(id: string): void;
  /** Wait until `n` notifications went out (shown or queued or dropped). */
  settled(n: number): Promise<void>;
}

const until = async (f: () => boolean, ms = 4000, what = 'condition'): Promise<void> => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function rig(): Promise<Rig> {
  const dir = mkdtempSync(path.join(tmpRoot, 'r-'));
  const m = await loadBundle(dir);
  const g = globalThis as unknown as { __syncAllRepos?: number };
  g.__syncAllRepos = 0;
  const hf = m.hostdFocus;
  const shown: Notif[] = [];
  const renderer: [string, unknown[]][] = [];
  // the daemon's platform, as index.ts builds it for ORCHESTRA_ROLE=hostd: no window, focus + notify are hostd-focus's; `platform.broadcast` reaches the attach server through `onBroadcast`
  m.initPlatform({
    kind: 'electron',
    broadcast() {},
    broadcastPtyData: () => false,
    canBroadcast: () => true,
    hasAttachedUi: () => true,
    getUserDataDir: () => dir,
    ...hf.hostdFocusPlatform,
  });
  await m.store.load();
  // the host methods of the daemon: the api-handlers table exactly as index.ts registers it, + this ticket's two daemon-only methods
  const captured = new Map<string, (event: unknown, ...args: any[]) => unknown>();
  for (const [method, channel] of Object.entries(m.METHOD_IPC_CHANNELS as Record<string, string>)) {
    const h = m.apiHandlers[method] as Fn;
    captured.set(channel, (_e, ...args) => h(...args));
  }
  const socketPath = path.join(dir, 'a.sock');
  let server: AttachServer | null = null;
  const startServer = async (): Promise<void> => {
    server = await createAttachServer({
      socketPath,
      methods: new Map([...buildHostMethods(captured, m.METHOD_IPC_CHANNELS), ...hf.focusHostMethods()]),
      hostVersion: '9.9.9',
      subscribe: m.onBroadcast,
      ...hf.withFocusSeams({ onAttach() {}, onDetach() {} }),
    });
  };
  await startServer();
  const clients: HostdClient[] = [];
  after(async () => {
    for (const c of clients) c.close();
    await server?.close();
  });
  const win = {
    focused: false,
    revealed: 0,
    on: {} as Record<string, () => void>,
    focus(v: boolean) {
      this.focused = v;
      this.on[v ? 'focus' : 'blur']?.();
    },
  };
  const count = (): number => hf.queuedNotifications().length + hf.droppedNotifications() + shown.length;
  return {
    m,
    shown,
    renderer,
    syncs: () => g.__syncAllRepos ?? 0,
    win,
    async attach(beforeBind) {
      const calls: [string, unknown[]][] = [];
      const link = await attachHostdClient({ socketPath, retryMinMs: 20, retryMaxMs: 80 });
      clients.push(link);
      await beforeBind?.();
      const handlers: ((c: string, a: unknown[]) => void)[] = [];
      const notifyPushes: unknown[][] = [];
      const clickers: (() => void)[] = [];
      const bound = hf.bindHostdFocusClient(
        {
          call: (method: string, args: unknown[]) => (calls.push([method, args]), link.call(method, args)),
          onPush: (h: (c: string, a: unknown[]) => void) => (handlers.push(h), link.onPush(h)),
          onLink: (cb: (s: { state: string }) => void) => link.onLink(cb),
        },
        { isFocused: () => win.focused, on: (ev: 'focus' | 'blur', h: () => void) => void (win.on[ev] = h), reveal: () => void win.revealed++ },
        (n: Notif, onClick: () => void) => {
          shown.push(n);
          clickers.push(onClick);
        },
      );
      link.onPush((c, a) => {
        if (c === hf.HOSTD_NOTIFY_CHANNEL) notifyPushes.push(a);
        renderer.push([c, a]); // what index.ts forwards to the renderer
      });
      return {
        calls,
        click: (i) => clickers[i](),
        detach: () => {
          link.close();
          return until(() => server?.clientCount() === 0, 4000, 'the daemon saw the client leave').catch(() => {});
        },
        redeliver: (i) => handlers.forEach((h) => h(hf.HOSTD_NOTIFY_CHANNEL, notifyPushes[i])),
        open: async (id) => {
          bound.noteActive(id);
          await link.call('setActiveWorkspace', [id]);
        },
        restartDaemon: async () => {
          await server?.close();
          await startServer();
          await until(() => server?.clientCount() === 1, 4000, 'the app re-attached to the restarted daemon');
        },
      } as Client;
    },
    ws: (id) => m.store.upsertWorkspace({ id, name: `ws-${id}`, repoPath: '/r', branch: `b-${id}`, worktreePath: `/r/${id}`, status: 'running', createdAt: 1 }),
    finish: (id) => m.applyAgentEvent(id, 'stop', undefined),
    question: (id) => m.applyAgentEvent(id, 'notify', undefined),
    async settled(n) {
      await until(() => count() >= n, 4000, `${n} notifications`);
      assert.equal(count(), n, `expected ${n} notifications, saw ${count()}`);
    },
  };
}

const idle = (ms = 80): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('1. focused on A: a finish of B notifies, a finish of A does not; window unfocused: both notify', async () => {
  const r = await rig();
  await r.ws('A');
  await r.ws('B');
  const c1 = await r.attach();
  r.win.focus(true);
  await c1.open('A');
  await idle();
  r.finish('B');
  await r.settled(1);
  assert.deepEqual(r.shown.map((n) => n.wsId), ['B'], 'focused on A: the finish of B notifies');
  r.m.applyAgentEvent('A', 'submit', undefined);
  r.finish('A');
  await idle(200);
  assert.deepEqual(r.shown.map((n) => n.wsId), ['B'], 'focused on A: the finish of A is seen — no toast');
  r.win.focus(false);
  await idle();
  r.m.applyAgentEvent('A', 'submit', undefined);
  r.finish('A');
  await r.settled(2);
  r.m.applyAgentEvent('B', 'submit', undefined);
  r.finish('B');
  await r.settled(3);
  assert.deepEqual(r.shown.map((n) => n.wsId), ['B', 'A', 'B'], 'window unfocused: both notify');
  // a question follows the same rule
  r.win.focus(true);
  await idle();
  r.question('A');
  await idle(200);
  assert.equal(r.shown.length, 3, 'a question on the open workspace of a focused window is seen');
  r.question('B');
  await r.settled(4);
});

test('1b. a re-attach re-sends the open workspace; a left client\'s workspace mutes nobody', async () => {
  const r = await rig();
  await r.ws('A');
  await r.ws('B');
  const c1 = await r.attach();
  r.win.focus(true);
  await c1.open('B');
  await idle();
  await c1.detach();
  const c2 = await r.attach(); // a NEW client that has opened nothing: B (the left client's) must not read as seen
  await idle();
  r.finish('B');
  await r.settled(1);
  assert.deepEqual(r.shown.map((n) => n.wsId), ['B'], 'the left client\'s open workspace is forgotten');
  // the same client re-attaches (reconnect) after opening A: the sync re-sends it, no renderer action needed
  await c2.open('A');
  await c2.restartDaemon(); // the SAME app binding reconnects by itself and answers with its focus + open workspace
  await until(() => r.m.hostdFocus.hostdFocusPlatform.isFocused(), 4000, 'the focus restored after the reconnect');
  await idle(100);
  r.m.applyAgentEvent('A', 'submit', undefined);
  r.finish('A');
  await idle(200);
  assert.equal(r.shown.length, 1, 'after the reconnect A is open again (re-sent by the sync): its finish is seen');
  assert.equal(r.m.hostdFocus.queuedNotifications().length, 0, 'seen, not merely queued');
});

test('2. no client: a finish is queued (bound 50, oldest dropped, ordered), shown once on attach, never twice', async () => {
  const r = await rig();
  const bound: number = r.m.hostdFocus.NOTIFY_QUEUE_BOUND;
  assert.equal(bound, 50, 'the stated bound');
  const total = bound + 3;
  for (let i = 0; i < total; i++) await r.ws(`w${i}`);
  for (let i = 0; i < total; i++) {
    r.finish(`w${i}`);
    await r.settled(i + 1); // sequential, so the queue order is the finish order
  }
  assert.equal(r.shown.length, 0, 'no client: nothing shown');
  assert.equal(r.m.hostdFocus.hostdFocusPlatform.isFocused(), false, 'no client: never seen');
  assert.equal(r.m.hostdFocus.queuedNotifications().length, bound, 'the queue is bounded');
  const c = await r.attach();
  await until(() => r.shown.length === bound, 4000, 'the replay');
  const ids = r.shown.map((n) => n.wsId);
  assert.deepEqual(ids, Array.from({ length: bound }, (_, i) => `w${i + total - bound}`), 'the newest `bound`, oldest first');
  assert.equal(r.m.hostdFocus.queuedNotifications().length, 0, 'replayed once: the queue is empty');
  c.redeliver(0); // the same push delivered twice
  assert.equal(r.shown.length, bound, 'a duplicated delivery is shown once');
  r.win.focus(true);
  await idle();
  assert.equal(r.m.hostdFocus.hostdFocusPlatform.isFocused(), true, 'attached and focused');
  await c.detach();
  assert.equal(r.m.hostdFocus.hostdFocusPlatform.isFocused(), false, 'the client left: never seen, whatever it last said');
  await r.attach(); // a new app launch
  await idle(200);
  assert.equal(r.shown.length, bound, 'a reattach shows nothing again');
});

test('3. a notification click focuses its workspace through the daemon', async () => {
  const r = await rig();
  await r.ws('B');
  const c = await r.attach();
  r.win.focus(false);
  await idle();
  r.finish('B');
  await r.settled(1);
  assert.equal(r.shown.length, 1);
  c.click(0);
  await until(() => r.renderer.some(([ch]) => ch === 'workspace:focus'), 4000, 'the daemon push of workspace:focus');
  assert.deepEqual(c.calls.filter(([m]) => m === 'notificationClick'), [['notificationClick', ['B']]], 'the click is a daemon call');
  assert.deepEqual(r.renderer.filter(([ch]) => ch === 'workspace:focus'), [['workspace:focus', ['B']]], 'the daemon pushes workspace:focus for it');
  assert.equal(r.win.revealed, 1, 'and the window is brought forward');
});

test('4. the focus-driven repo sync runs once per focus', async () => {
  const r = await rig();
  r.win.focus(true); // focused before the app attaches
  const c = await r.attach();
  await idle(200);
  assert.equal(r.syncs(), 1, 'attach with a focused window: one sync (the resync after attach repeats `true`, not a new focus)');
  r.win.focus(true);
  r.win.focus(true);
  await idle();
  assert.equal(r.syncs(), 1, 'repeated `true` is the same focus');
  r.win.focus(false);
  await idle();
  assert.equal(r.syncs(), 1, 'a blur syncs nothing');
  r.win.focus(true);
  await idle();
  assert.equal(r.syncs(), 2, 'a new focus syncs once');
  assert.equal(c.calls.filter(([m, a]) => m === 'setFocus' && a[0] === true).length >= 3, true);
});

test('wiring: the daemon platform, the attach server and the app window are bound to this module (the entry points index.ts / hostd-host.ts cannot load under node --test)', () => {
  const code = (f: string): string => readFileSync(path.join(repoRoot, 'src/main', f), 'utf8');
  const index = code('index.ts');
  assert.match(index, /ROLE === 'hostd' \? \{ \.\.\.createElectronPlatform\(\(\) => null\), hasAttachedUi: \(\) => true, \.\.\.hostdFocusPlatform \}/, 'the daemon platform takes isFocused + notify from the attached client');
  assert.match(index, /bindHostdFocusClient\(\s*link,/, 'the app window reports its focus to the daemon and shows its notifications');
  assert.match(index, /ipcMain\.handle\(METHOD_IPC_CHANNELS\.setActiveWorkspace, [^)]*\) => \{\s*focusBinding\.noteActive\(id\);\s*return link\.call\('setActiveWorkspace', \[id\]\)/, 'the renderer\'s open workspace reaches the daemon and the binding');
  const host = code('hostd-host.ts');
  assert.match(host, /\.\.\.focusHostMethods\(\)/, 'setFocus / notificationClick / notificationsReady are served');
  assert.match(host, /\.\.\.withFocusSeams\(\{ \.\.\.reverseServerSeams\(\) \}\)/, 'the client\'s attach / detach open / close its focus state');
});

test('2b. a notification raised after the socket is attached but before the app listens is shown, not lost', async () => {
  const r = await rig();
  await r.ws('B');
  await r.attach(async () => {
    r.finish('B'); // the daemon raises it now: the client is attached, its listeners are not bound yet
    await idle(300);
  });
  await until(() => r.shown.length === 1, 4000, 'the toast');
  assert.deepEqual(r.shown.map((n) => n.wsId), ['B']);
});
