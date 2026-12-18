// #843 — an agent's `orchestra browser` call reaches the attached app's panel THROUGH the host (daemon), and fails cleanly when it cannot.
// Product modules, wired as the product wires them: `routeBrowserRequest` (the host's /browser route) → `requestClient` →
// a real Unix socket (NDJSON, the shape of the hostd transport) → `answerHostRequest` + `serveForwardedBrowserCall` (the app) and, for
// billing, `followBrowserTabSource` → `currentBrowserTabMemory` (the samplers' read). The one stand-in is the panel itself (Electron):
// each test app answers with a per-workspace endpoint it records; the packaged-app rigs (criterion 5) cover the real panel.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createSessionKeyRegistry } from './session-identity.ts';
import { routeBrowserRequest, serveForwardedBrowserCall, type BrowserPanelCall, type BrowserReply, type BrowserRouteDeps } from './browser-request-route.ts';
import { answerHostRequest, attachClientLink, clientAttached, onClientLinkChange, requestClient, type ClientLinkHandle, type HostRequestHandlers } from './hostd-reverse-call.ts';
import { BROWSER_TAB_SOURCE_METHOD, attachedAppProcs, followBrowserTabSource, refreshAttachedAppProcs, snapshotBrowserTabSource, withAttachedAppProcs } from './browser-tab-source-remote.ts';
import { currentBrowserTabMemory, setBrowserTabSource, type BrowserTabSource } from './browser-tab-memory.ts';
import type { ProcSample } from '../shared/resources.ts';

const MB = 1024 * 1024;
const cleanups: Array<() => void> = [];
afterEach(async () => {
  while (cleanups.length) cleanups.pop()!();
  setBrowserTabSource(null);
  for (let n = 0; clientAttached() && n < 200; n++) await new Promise((r) => setTimeout(r, 5)); // the host sees the closes a tick later
});

/** Host side of the transport: attach the socket as THE client link; replies are fed back, a close detaches. */
function hostSide(sock: net.Socket): ClientLinkHandle {
  const link = attachClientLink((f) => sock.write(`${JSON.stringify(f)}\n`));
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (c: string) => {
    buf += c;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      link.deliver(JSON.parse(line));
    }
  });
  sock.on('close', () => link.detach());
  sock.on('error', () => {});
  return link;
}

interface App {
  sock: net.Socket;
  /** workspaces the app was asked to serve, in order */
  asked: string[];
  close(): Promise<void>;
}

/** The "app": connects to the host over a real socket and answers host requests with `handlers`. */
async function attachApp(handlers: HostRequestHandlers): Promise<App> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf843-'));
  const sockPath = path.join(dir, 'h.sock');
  const server = net.createServer((s) => hostSide(s));
  await new Promise<void>((r) => server.listen(sockPath, r));
  const sock = net.createConnection(sockPath);
  await new Promise<void>((r) => sock.once('connect', () => r()));
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (c: string) => {
    buf += c;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      answerHostRequest(JSON.parse(line), handlers, (f) => sock.write(`${JSON.stringify(f)}\n`));
    }
  });
  sock.on('error', () => {});
  // the host's accept can lag the client's connect by a tick
  for (let n = 0; !clientAttached() && n < 100; n++) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 30)); // the attach edge (deferred, #843) has fired and its own refresh settled
  const app: App = {
    sock,
    asked: [],
    close: async () => {
      sock.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  cleanups.push(() => {
    sock.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return app;
}

/** The test app's panel: one endpoint per workspace, a record of who was asked. */
function panelOf(asked: string[], opts: { delayMs?: number; never?: boolean } = {}): (call: BrowserPanelCall) => Promise<BrowserReply> {
  return async (call) => {
    asked.push(call.wsId);
    if (opts.never) return new Promise<BrowserReply>(() => {});
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (call.op === 'tabs') return { ok: true, tabs: [{ id: `tab-of-${call.wsId}`, title: `page of ${call.wsId}`, url: `https://${call.wsId}.example/`, active: true, opener: 'user', closable: false } as never] };
    return { ok: true, binary: '/opt/agent-browser', wsUrl: `ws://127.0.0.1:9/${call.wsId}`, env: { AGENT_BROWSER_CDP: `ws://127.0.0.1:9/${call.wsId}`, PANEL_OF: call.wsId } };
  };
}

function hostDeps(registry: ReturnType<typeof createSessionKeyRegistry>, open: Record<string, 'live' | 'archived'>, extra: Partial<BrowserRouteDeps> = {}): BrowserRouteDeps {
  return {
    verify: (id, key) => registry.verify(id, key),
    workspaceState: (id) => open[id] ?? 'unknown',
    panelsHere: () => false, // the daemon: no window, no panel
    servePanel: () => Promise.reject(new Error('the daemon must never serve a panel itself')),
    ...extra,
  };
}

function registryWith(keys: Record<string, string>): ReturnType<typeof createSessionKeyRegistry> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf843k-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reg = createSessionKeyRegistry(path.join(dir, 'keys.json'));
  for (const [id, k] of Object.entries(keys)) reg.register(id, k);
  return reg;
}

const appHandlers = (asked: string[], opts?: Parameters<typeof panelOf>[1]): HostRequestHandlers => ({
  'browser.call': (p) => serveForwardedBrowserCall(p, panelOf(asked, opts)),
});

// ── 1 ── the call returns the page of ITS workspace's panel, never another's ────────────────────────────────

test('C1 with the app attached, snapshot / click / screenshot calls reach the panel of the caller\'s OWN workspace only', async () => {
  const asked: string[] = [];
  await attachApp(appHandlers(asked));
  const reg = registryWith({ wsA: 'key-a', wsB: 'key-b' });
  const deps = hostDeps(reg, { wsA: 'live', wsB: 'live' });

  // three agent commands of workspace A (each is one `/browser` call from the CLI), then one of B
  for (let n = 0; n < 3; n++) {
    const r = await routeBrowserRequest({ id: 'wsA', key: 'key-a', shotDir: '/tmp/agent/browser' }, deps);
    assert.equal(r.ok, true);
    assert.equal((r as { env: Record<string, string> }).env.PANEL_OF, 'wsA');
    assert.match((r as { wsUrl: string }).wsUrl, /\/wsA$/);
  }
  const b = await routeBrowserRequest({ id: 'wsB', key: 'key-b' }, deps);
  assert.equal((b as { env: Record<string, string> }).env.PANEL_OF, 'wsB');
  const tabs = await routeBrowserRequest({ id: 'wsA', key: 'key-a', op: 'tabs' }, deps);
  assert.match(JSON.stringify(tabs), /page of wsA/);
  assert.doesNotMatch(JSON.stringify(tabs), /wsB/);
  assert.deepEqual(asked, ['wsA', 'wsA', 'wsA', 'wsB', 'wsA']);
});

test('C1b no argument re-points the call: a workspace id smuggled beside the verified one, another workspace\'s id with this key, a stale key — the app is never asked', async () => {
  const asked: string[] = [];
  await attachApp(appHandlers(asked));
  const reg = registryWith({ wsA: 'key-a', wsB: 'key-b' });
  const deps = hostDeps(reg, { wsA: 'live', wsB: 'live', wsGone: 'archived' });

  const smuggled = await routeBrowserRequest({ id: 'wsA', key: 'key-a', wsId: 'wsB', ws: 'wsB', workspace: 'wsB' }, deps);
  assert.equal((smuggled as { env: Record<string, string> }).env.PANEL_OF, 'wsA');
  assert.deepEqual(asked, ['wsA']);

  asked.length = 0;
  const cross = await routeBrowserRequest({ id: 'wsB', key: 'key-a' }, deps); // B's id, A's key
  assert.deepEqual([cross.ok, (cross as { code?: string }).code], [false, 'superseded']);
  const stale = await routeBrowserRequest({ id: 'wsA', key: 'an-older-key' }, deps);
  assert.deepEqual([stale.ok, (stale as { code?: string }).code], [false, 'superseded']);
  const nokey = await routeBrowserRequest({ id: 'wsA' }, deps);
  assert.equal((nokey as { code?: string }).code, 'unregistered');
  const unknown = await routeBrowserRequest({ id: 'wsX', key: 'k' }, deps);
  assert.equal(unknown.ok, false);
  assert.deepEqual(asked, [], 'a refused call never crosses to the app');
});

// ── 2 ── no app attached: a clear message, not a hang ───────────────────────────────────────────────────────

test('C2 with no app attached the call fails at once with a message that names « open Orchestra »', { timeout: 3000 }, async () => {
  assert.equal(clientAttached(), false);
  const reg = registryWith({ wsA: 'key-a' });
  const t0 = Date.now();
  const r = await routeBrowserRequest({ id: 'wsA', key: 'key-a' }, hostDeps(reg, { wsA: 'live' }));
  assert.ok(Date.now() - t0 < 1000, 'answered immediately, no wait for a timeout');
  assert.equal(r.ok, false);
  assert.equal((r as { code: string }).code, 'unavailable');
  assert.match((r as { error: string }).error, /open Orchestra/);
});

test('C2b an app that attached and then quit reads the same refusal', { timeout: 5000 }, async () => {
  const asked: string[] = [];
  const app = await attachApp(appHandlers(asked));
  const reg = registryWith({ wsA: 'key-a' });
  const deps = hostDeps(reg, { wsA: 'live' });
  assert.equal((await routeBrowserRequest({ id: 'wsA', key: 'key-a' }, deps)).ok, true);
  await app.close();
  for (let n = 0; clientAttached() && n < 100; n++) await new Promise((r) => setTimeout(r, 5));
  const r = await routeBrowserRequest({ id: 'wsA', key: 'key-a' }, deps);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /open Orchestra/);
});

test('C2c a reconnecting app replaces its half-dead predecessor (one provider, the newest) and the calls go to it', async () => {
  const askedOld: string[] = [];
  const askedNew: string[] = [];
  await attachApp(appHandlers(askedOld));
  await attachApp(appHandlers(askedNew));
  const reg = registryWith({ wsA: 'key-a' });
  const r = await routeBrowserRequest({ id: 'wsA', key: 'key-a' }, hostDeps(reg, { wsA: 'live' }));
  assert.equal(r.ok, true);
  assert.deepEqual([askedOld, askedNew], [[], ['wsA']]);
});

// ── 3 ── a slow reply and a detach fail the call ───────────────────────────────────────────────────────────

test('C3 a reply slower than the timeout fails the call cleanly; the next call is unaffected and the late reply is dropped', { timeout: 8000 }, async () => {
  const askedSlow: string[] = [];
  await attachApp(appHandlers(askedSlow, { delayMs: 400 }));
  const reg = registryWith({ wsA: 'key-a' });
  const t0 = Date.now();
  const r = await routeBrowserRequest({ id: 'wsA', key: 'key-a' }, hostDeps(reg, { wsA: 'live' }, { timeoutMs: () => 100 }));
  assert.ok(Date.now() - t0 < 350, 'gave up at the timeout, not at the reply');
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /did not answer browser\.call within 100 ms/);
  assert.match((r as { error: string }).error, /open Orchestra/);
  await new Promise((res) => setTimeout(res, 500)); // the late reply lands now: nothing throws
  const ok = await routeBrowserRequest({ id: 'wsA', key: 'key-a' }, hostDeps(reg, { wsA: 'live' }, { timeoutMs: () => 3000 }));
  assert.equal(ok.ok, true);
});

test('C3b an app that detaches mid-call fails the call at the detach, not at the timeout', { timeout: 8000 }, async () => {
  const asked: string[] = [];
  const app = await attachApp(appHandlers(asked, { never: true }));
  const reg = registryWith({ wsA: 'key-a' });
  const t0 = Date.now();
  const pending = routeBrowserRequest({ id: 'wsA', key: 'key-a' }, hostDeps(reg, { wsA: 'live' }, { timeoutMs: () => 60_000 }));
  for (let n = 0; asked.length === 0 && n < 100; n++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(asked, ['wsA'], 'the app had the call in hand');
  app.sock.destroy();
  const r = await pending;
  assert.ok(Date.now() - t0 < 3000, 'failed at the detach');
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /detached/);
  assert.match((r as { error: string }).error, /open Orchestra/);
});

test('C3c an app whose handler throws fails the call with the app\'s reason (no hang, no fake reply)', async () => {
  await attachApp({ 'browser.call': () => { throw new Error('boom in the panel'); } });
  const reg = registryWith({ wsA: 'key-a' });
  const r = await routeBrowserRequest({ id: 'wsA', key: 'key-a' }, hostDeps(reg, { wsA: 'live' }));
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /boom in the panel/);
});

test('C3d a call the host already gave up on is refused by the app when it finally reaches it (a frozen app must not rebuild an archived workspace\'s panel)', async () => {
  const asked: string[] = [];
  const serve = panelOf(asked);
  const late = await serveForwardedBrowserCall({ wsId: 'wsA', expiresAt: Date.now() - 1 }, serve);
  assert.equal(late.ok, false);
  assert.deepEqual(asked, [], 'the panel was never touched');
  const live = await serveForwardedBrowserCall({ wsId: 'wsA', expiresAt: Date.now() + 5000 }, serve);
  assert.equal(live.ok, true);
  assert.deepEqual(asked, ['wsA']);
});

test('C3e the host stamps the deadline it waits until on every forwarded call', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const reg = registryWith({ wsA: 'key-a' });
  const deps = hostDeps(reg, { wsA: 'live' }, { request: async (_m, payload) => { seen.push(payload as Record<string, unknown>); return { ok: true, binary: '/b', wsUrl: 'ws://x', env: {} }; }, timeoutMs: () => 5000 });
  const t0 = Date.now();
  await routeBrowserRequest({ id: 'wsA', key: 'key-a' }, deps);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['expiresAt', 'wsId'], 'wsId + deadline only — never the key');
  assert.ok((seen[0].expiresAt as number) >= t0 + 5000 - 50 && (seen[0].expiresAt as number) <= Date.now() + 5000);
});

test('C4e a replaced app\'s copy is never billed under its successor (no panel until the new app answers)', async () => {
  const follower = followBrowserTabSource({ enabled: () => true, intervalMs: 3_600_000 });
  cleanups.push(() => follower.stop());
  await attachApp(tabHandlers(appSource([['wsA', 't1', 120]])));
  assert.equal(await follower.refreshNow(), true);
  await attachApp({ [BROWSER_TAB_SOURCE_METHOD]: () => snapshotBrowserTabSource(null) }); // successor with no panel module
  assert.equal(currentBrowserTabMemory(undefined, undefined, table), undefined);
});

test('C4g (#961) the attached app\'s Electron processes join the host\'s `app` list while it is attached, and leave with it', async () => {
  const follower = followBrowserTabSource({ enabled: () => true, intervalMs: 3_600_000 });
  cleanups.push(() => follower.stop());
  const procs = [{ type: 'Tab', pid: 4242, cpuPct: 1, memBytes: 400 * MB }, { type: 'Browser', pid: 4000, cpuPct: 0, memBytes: 90 * MB }];
  const src = appSource([['wsA', 't1', 120]]);
  const app = await attachApp({ [BROWSER_TAB_SOURCE_METHOD]: () => snapshotBrowserTabSource(src, () => procs) });
  assert.equal(await follower.refreshNow(), true);
  const own = [{ type: 'Browser', pid: 4000, cpuPct: 3, memBytes: 80 * MB }];
  assert.deepEqual(withAttachedAppProcs(own).map((m) => m.pid), [4000, 4242], 'the app\'s renderer is listed; a pid the host already lists is not counted twice');
  assert.equal(withAttachedAppProcs(own)[0].memBytes, 80 * MB, 'the host\'s own row wins');
  procs[0] = { ...procs[0], memBytes: 500 * MB }; // the page kept filling after the follower's pull
  await refreshAttachedAppProcs();
  assert.equal(withAttachedAppProcs(own).find((m) => m.pid === 4242)?.memBytes, 500 * MB, 'the page\'s sample re-reads the app, not the 3 s old copy');
  assert.deepEqual(attachedAppProcs(Date.now() + 60_000), [], 'a copy past the trust window reads as no app');
  app.sock.destroy();
  for (let n = 0; clientAttached() && n < 100; n++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(withAttachedAppProcs(own), own, 'no app attached → the host\'s own processes only');
});

test('C4f the follower withdraws only its own source: a source registered by someone else survives a detach', async () => {
  const follower = followBrowserTabSource({ enabled: () => true, intervalMs: 3_600_000 });
  cleanups.push(() => follower.stop());
  const app = await attachApp(tabHandlers(appSource([['wsA', 't1', 120]])));
  assert.equal(await follower.refreshNow(), true);
  const other = appSource([['wsOther', 't1', 7]]);
  setBrowserTabSource(other);
  app.sock.destroy();
  for (let n = 0; clientAttached() && n < 100; n++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(currentBrowserTabMemory(undefined, undefined, table)?.byWorkspace.map((w) => w.wsId), ['wsOther']);
});

test('C2d a listener of the attach edge asking the app at once never writes ahead of the transport\'s hello reply', async () => {
  const lines: string[] = [];
  const off = onClientLinkChange((a) => { if (a) void requestClient('browser.tabSource', {}, { timeoutMs: 50 }).catch(() => {}); });
  cleanups.push(off);
  const link = attachClientLink((f) => lines.push(`rq:${f.method}`));
  lines.push('hello-reply'); // what hostd-server writes right after onAttach, on the same tick
  await new Promise((r) => setTimeout(r, 30));
  link.detach();
  assert.deepEqual(lines, ['hello-reply', 'rq:browser.tabSource'], 'the hello reply is the first line the app reads');
});

// ── 4 ── tab memory: live panel from the attached app, « no panel » with none ───────────────────────────────

const row = (pid: number, memBytes: number): ProcSample => ({ pid, ppid: 1, comm: 'chrome', cpuTicks: 0, cpuPct: null, memBytes });
const table = (pids: readonly number[]): readonly ProcSample[] => pids.map((p) => row(p, p * MB));

function appSource(tabs: Array<[string, string, number | null]>): BrowserTabSource {
  return { tabs: () => tabs.map(([wsId, tabId, pid]) => ({ wsId, tabId, pid })), nonTabPids: () => [1] };
}
const tabHandlers = (src: BrowserTabSource): HostRequestHandlers => ({ [BROWSER_TAB_SOURCE_METHOD]: () => snapshotBrowserTabSource(src) });

test('C4 the samplers read the attached app\'s live panel, and « no panel » (undefined, never 0 MB) before attach and after detach', async () => {
  assert.equal(currentBrowserTabMemory(undefined, undefined, table), undefined, 'nothing attached yet: no panel');
  const follower = followBrowserTabSource({ enabled: () => true, intervalMs: 3_600_000 });
  cleanups.push(() => follower.stop());
  const live = appSource([['wsA', 't1', 120], ['wsB', 't1', 80]]);
  const app = await attachApp(tabHandlers(live));
  assert.equal(await follower.refreshNow(), true);
  const view = currentBrowserTabMemory(undefined, undefined, table);
  assert.deepEqual(view?.byWorkspace.map((w) => [w.wsId, w.bytes]), [['wsA', 120 * MB], ['wsB', 80 * MB]]);

  // the app opens another tab: the next read (after a refresh) bills it
  const grown = appSource([['wsA', 't1', 120], ['wsA', 't2', 90], ['wsB', 't1', 80]]);
  app.sock.removeAllListeners('data');
  let buf = '';
  app.sock.on('data', (c: string) => {
    buf += c;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      answerHostRequest(JSON.parse(line), tabHandlers(grown), (f) => app.sock.write(`${JSON.stringify(f)}\n`));
    }
  });
  await follower.refreshNow();
  assert.equal(currentBrowserTabMemory(undefined, undefined, table)?.byWorkspace.find((w) => w.wsId === 'wsA')?.bytes, 210 * MB);

  app.sock.destroy();
  for (let n = 0; clientAttached() && n < 100; n++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(currentBrowserTabMemory(undefined, undefined, table), undefined, 'detached: no panel — not an empty view, not 0 MB');
});

test('C4b a copy the app stopped refreshing is not trusted: past its age the read is « no panel »', async () => {
  let t = 1_000;
  const follower = followBrowserTabSource({ enabled: () => true, intervalMs: 3_600_000, maxAgeMs: 5_000, now: () => t });
  cleanups.push(() => follower.stop());
  await attachApp(tabHandlers(appSource([['wsA', 't1', 120]])));
  assert.equal(await follower.refreshNow(), true);
  assert.equal(currentBrowserTabMemory(undefined, undefined, table)?.byWorkspace[0].bytes, 120 * MB);
  t += 6_000;
  assert.equal(currentBrowserTabMemory(undefined, undefined, table), undefined);
});

test('C4d an attached app with no panel module is « no panel » too, not an empty (0 MB) one', async () => {
  const follower = followBrowserTabSource({ enabled: () => true, intervalMs: 3_600_000 });
  cleanups.push(() => follower.stop());
  await attachApp({ [BROWSER_TAB_SOURCE_METHOD]: () => snapshotBrowserTabSource(null) });
  assert.equal(await follower.refreshNow(), false);
  assert.equal(currentBrowserTabMemory(undefined, undefined, table), undefined);
});

test('C4c an app-host (it owns its panels) is never touched by the follower: its own source survives an attach/detach', async () => {
  const own = appSource([['wsA', 't1', 33]]);
  setBrowserTabSource(own);
  const follower = followBrowserTabSource({ enabled: () => false, intervalMs: 3_600_000 });
  cleanups.push(() => follower.stop());
  const app = await attachApp(tabHandlers(appSource([['wsZ', 't9', 99]])));
  assert.equal(await follower.refreshNow(), false);
  assert.deepEqual(currentBrowserTabMemory(undefined, undefined, table)?.byWorkspace.map((w) => w.wsId), ['wsA']);
  app.sock.destroy();
  for (let n = 0; clientAttached() && n < 100; n++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(currentBrowserTabMemory(undefined, undefined, table)?.byWorkspace.map((w) => w.wsId), ['wsA']);
});

// ── wiring pins (browser-cdp-host.ts imports Electron: it cannot be loaded under plain node) ───────────────────

test('W1 the real dispatchBrowserRequest verifies on the host, serves locally only when it owns the panels, and the app answers the same method', () => {
  const host = fs.readFileSync(new URL('./browser-cdp-host.ts', import.meta.url), 'utf8');
  assert.match(host, /export function dispatchBrowserRequest[\s\S]*routeBrowserRequest\(msg, \{[\s\S]*verify: \(id, key\) => sessionKeys\(\)\.verify\(id, key\)/);
  assert.match(host, /panelsHere: panelsAreLocal/);
  assert.match(host, /panelsAreLocal = \(\): boolean => bp\.hasPanelHost\(\)/);
  assert.match(host, /export const browserHostRequestHandlers[\s\S]*\[BROWSER_CALL_METHOD\]: \(payload\) => serveForwardedBrowserCall\(payload, \(call\) => servePanelCall\(call, \(\) => call\.expiresAt === undefined/);
  assert.match(host, /\[BROWSER_TAB_SOURCE_METHOD\]: \(\) => snapshotBrowserTabSource\(getBrowserTabSource\(\)\)/);
  const hooks = fs.readFileSync(new URL('./hooks-server.ts', import.meta.url), 'utf8');
  assert.match(hooks, /followBrowserTabSource\(\{ enabled: \(\) => !panelsAreLocal\(\)/);
  assert.match(hooks, /tabFollower\?\.stop\(\)/);
  const panel = fs.readFileSync(new URL('./browser-panel.ts', import.meta.url), 'utf8');
  assert.match(panel, /export function hasPanelHost\(\): boolean \{\s*return getWindow !== null;/);
});

// ── the real transport of #457 (attach server + client), the app's handler bound as `initBrowserCliHost` binds it ──

test('T1 over #457\'s real attach socket: the agent\'s /browser call reaches the attached app\'s handler for ITS workspace; after the app closes it reads « open Orchestra »', { timeout: 10_000 }, async () => {
  const { createAttachServer } = await import('./hostd-server.ts');
  const { attachHostdClient } = await import('./hostd-client.ts');
  const { bindHostRequestHandlers, reverseClientSeam, reverseServerSeams } = await import('./hostd-reverse-wiring.ts');
  const { clientHandshake, serverHandshake } = await import('./hostd-handshake-wiring.ts');
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.cache', 'bf843-t1-'));
  const asked: string[] = [];
  bindHostRequestHandlers(appHandlers(asked));
  const server = await createAttachServer({ socketPath: path.join(dir, 'h.sock'), methods: new Map(), hostVersion: 'd', subscribe: () => () => {}, answerHello: serverHandshake('d', 1), ...reverseServerSeams() });
  const client = await attachHostdClient({ socketPath: server.socketPath, retryMinMs: 20, ...clientHandshake('a'), onUnknownFrame: reverseClientSeam() });
  try {
    for (let n = 0; !clientAttached() && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
    const reg = registryWith({ wsA: 'key-a', wsB: 'key-b' });
    const deps = hostDeps(reg, { wsA: 'live', wsB: 'live' });
    const a = await routeBrowserRequest({ id: 'wsA', key: 'key-a', shotDir: path.join(dir, 'shots') }, deps);
    assert.equal((a as { env: Record<string, string> }).env.PANEL_OF, 'wsA');
    const bad = await routeBrowserRequest({ id: 'wsB', key: 'key-a' }, deps);
    assert.equal(bad.ok, false);
    assert.deepEqual(asked, ['wsA']);
    client.close();
    for (let n = 0; clientAttached() && n < 200; n++) await new Promise((r) => setTimeout(r, 10));
    const gone = await routeBrowserRequest({ id: 'wsA', key: 'key-a' }, deps);
    assert.match((gone as { error: string }).error, /open Orchestra/);
  } finally {
    client.close();
    await server.close();
    bindHostRequestHandlers({});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W2 the app binds the browser handlers at boot (initBrowserCliHost → bindHostRequestHandlers)', () => {
  const host = fs.readFileSync(new URL('./browser-cdp-host.ts', import.meta.url), 'utf8');
  assert.match(host, /export function initBrowserCliHost\(\): void \{[\s\S]{0,300}bindHostRequestHandlers\(browserHostRequestHandlers\)/);
});
