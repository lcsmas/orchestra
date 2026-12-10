import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
      `export { initPlatform } from ${src('platform/index.ts')};\nexport * as hostdFocus from ${src('hostd-focus.ts')};\nexport { apiHandlers } from ${src('api-handlers.ts')};\n`,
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
  detach(): void;
  /** Re-deliver the i-th `hostd:notify` push (a duplicated delivery). */
  redeliver(i: number): void;
  /** The renderer opens a workspace: the app's forwarder tells the daemon and the focus binding (what #457's forwarder does). */
  open(id: string | null): Promise<void>;
  /** The daemon's attach server accepts this binding's connection again (reconnect after a restart / socket loss). */
  reattach(): void;
}
interface Rig {
  m: Bundle;
  shown: Notif[];
  renderer: [string, unknown[]][];
  syncs(): number;
  win: { focused: boolean; revealed: number; focus(v: boolean): void };
  attach(): Client;
  ws(id: string): Promise<void>;
  finish(id: string): void;
  question(id: string): void;
  /** Wait until `n` notifications went out (shown or queued or dropped). */
  settled(n: number): Promise<void>;
}

async function rig(): Promise<Rig> {
  const dir = mkdtempSync(path.join(tmpRoot, 'r-'));
  const m = await loadBundle(dir);
  const g = globalThis as unknown as { __syncAllRepos?: number };
  g.__syncAllRepos = 0;
  const hf = m.hostdFocus;
  const shown: Notif[] = [];
  const renderer: [string, unknown[]][] = [];
  let toClient: ((c: string, a: unknown[]) => void) | null = null;
  // the daemon's platform: focus + notify are hostd-focus's (the platform seam members a windowless daemon backs with it); broadcast fans to the attached client
  m.initPlatform({
    kind: 'electron',
    broadcast: (c: string, ...a: unknown[]) => toClient?.(c, a),
    broadcastPtyData: () => false,
    canBroadcast: () => true,
    hasAttachedUi: () => true,
    getUserDataDir: () => dir,
    ...hf.hostdFocusPlatform,
  });
  await m.store.load();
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
    attach() {
      const calls: [string, unknown[]][] = [];
      const handlers: Record<string, Fn> = { setActiveWorkspace: m.apiHandlers.setActiveWorkspace, ...hf.HOSTD_FOCUS_METHODS };
      const pushHandlers: ((c: string, a: unknown[]) => void)[] = [];
      const notifyPushes: unknown[][] = [];
      const clickers: (() => void)[] = [];
      const toClientOfThis = (c: string, a: unknown[]): void => {
        if (c === hf.HOSTD_NOTIFY_CHANNEL) notifyPushes.push(a);
        pushHandlers.forEach((h) => h(c, a));
        renderer.push([c, a]);
      };
      toClient = toClientOfThis;
      // the app binds first (its socket is open), THEN the daemon's attach server marks it attached and replays; a client call lands after the attach
      const bound = hf.bindHostdFocusClient(
        {
          call: async (method: string, args: unknown[]) => {
            await Promise.resolve();
            calls.push([method, args]);
            return handlers[method]?.(...args);
          },
          onPush: (h: (c: string, a: unknown[]) => void) => pushHandlers.push(h),
        },
        { isFocused: () => win.focused, on: (ev: 'focus' | 'blur', h: () => void) => void (win.on[ev] = h), reveal: () => void win.revealed++ },
        (n: Notif, onClick: () => void) => {
          shown.push(n);
          clickers.push(onClick);
        },
      );
      let detach = hf.attachFocusClient();
      return {
        reattach: () => {
          toClient = toClientOfThis;
          detach = hf.attachFocusClient();
        },
        calls,
        click: (i) => clickers[i](),
        detach: () => {
          detach();
          toClient = null;
        },
        open: async (id) => {
          bound.noteActive(id);
          await calls.push(['setActiveWorkspace', [id]]);
          await m.apiHandlers.setActiveWorkspace(id);
        },
        redeliver: (i) => pushHandlers.forEach((h) => h(hf.HOSTD_NOTIFY_CHANNEL, notifyPushes[i])),
      };
    },
    ws: (id) => m.store.upsertWorkspace({ id, name: `ws-${id}`, repoPath: '/r', branch: `b-${id}`, worktreePath: `/r/${id}`, status: 'running', createdAt: 1 }),
    finish: (id) => m.applyAgentEvent(id, 'stop', undefined),
    question: (id) => m.applyAgentEvent(id, 'notify', undefined),
    async settled(n) {
      for (let i = 0; i < 200 && count() < n; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(count(), n, `expected ${n} notifications, saw ${count()}`);
    },
  };
}

const idle = (ms = 80): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('1. focused on A: a finish of B notifies, a finish of A does not; window unfocused: both notify', async () => {
  const r = await rig();
  await r.ws('A');
  await r.ws('B');
  const c1 = r.attach();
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
  const c1 = r.attach();
  r.win.focus(true);
  await c1.open('B');
  await idle();
  c1.detach();
  const c2 = r.attach(); // a NEW client that has opened nothing: B (the left client's) must not read as seen
  await idle();
  r.finish('B');
  await r.settled(1);
  assert.deepEqual(r.shown.map((n) => n.wsId), ['B'], 'the left client\'s open workspace is forgotten');
  // the same client re-attaches (reconnect) after opening A: the sync re-sends it, no renderer action needed
  await c2.open('A');
  c2.detach();
  c2.reattach(); // the SAME app binding, the daemon's attach server connects it again
  await idle();
  r.m.applyAgentEvent('A', 'submit', undefined);
  r.finish('A');
  await idle(200);
  assert.equal(r.shown.length, 1, 'after the reconnect A is open again (re-sent by the sync): its finish is seen');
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
  const c = r.attach();
  await idle();
  const ids = r.shown.map((n) => n.wsId);
  assert.deepEqual(ids, Array.from({ length: bound }, (_, i) => `w${i + total - bound}`), 'the newest `bound`, oldest first');
  assert.equal(r.m.hostdFocus.queuedNotifications().length, 0, 'replayed once: the queue is empty');
  c.redeliver(0); // the same push delivered twice
  assert.equal(r.shown.length, bound, 'a duplicated delivery is shown once');
  r.win.focus(true);
  await idle();
  assert.equal(r.m.hostdFocus.hostdFocusPlatform.isFocused(), true, 'attached and focused');
  c.detach();
  assert.equal(r.m.hostdFocus.hostdFocusPlatform.isFocused(), false, 'the client left: never seen, whatever it last said');
  r.attach(); // a reconnect
  await idle();
  assert.equal(r.shown.length, bound, 'a reattach shows nothing again');
});

test('3. a notification click focuses its workspace through the daemon', async () => {
  const r = await rig();
  await r.ws('B');
  const c = r.attach();
  r.win.focus(false);
  await idle();
  r.finish('B');
  await r.settled(1);
  assert.equal(r.shown.length, 1);
  c.click(0);
  await idle();
  assert.deepEqual(c.calls.filter(([m]) => m === 'notificationClick'), [['notificationClick', ['B']]], 'the click is a daemon call');
  assert.deepEqual(r.renderer.filter(([ch]) => ch === 'workspace:focus'), [['workspace:focus', ['B']]], 'the daemon pushes workspace:focus for it');
  assert.equal(r.win.revealed, 1, 'and the window is brought forward');
});

test('4. the focus-driven repo sync runs once per focus', async () => {
  const r = await rig();
  r.win.focus(true); // focused before the app attaches
  const c = r.attach();
  await idle();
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
