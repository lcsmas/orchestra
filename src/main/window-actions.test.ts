// #1187 — every window verb of the registry has an action in the app, and it behaves as the window: the same service, the same refusals, the window told.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI_REGISTRY } from '../shared/cli-registry.ts';
import { isFrontendOnlyMethod } from '../shared/host-api-split.ts';
import { serveWindowCall, windowActions, type DesignActions, type LoginActions } from './window-actions.ts';
import { createBrowserProfilesService, type BrowserProfilesDeps } from './browser-profiles.ts';
import { createChromeSyncSettingsService, createChromeSyncSettingsStore } from './chrome-sync-settings.ts';
import { createBlocNavigationGate } from './bloc-html-guard.ts';
import type { BrowserProfile, BrowserPanelState } from '../shared/types.ts';
import type { WindowCommand } from '../shared/window-verbs.ts';

export function profileWorld(ids: readonly string[] = ['a', 'b']) {
  let profiles: BrowserProfile[] = [{ id: 'bp-000000000001', name: 'Principal', createdAt: 1 }];
  const ws = new Map<string, string | undefined>(ids.map((id) => [id, undefined]));
  let n = 1;
  const deps: BrowserProfilesDeps = {
    getProfiles: () => profiles,
    setProfiles: async (next) => { profiles = next; },
    workspaces: () => [...ws].map(([id, browserProfileId]) => ({ id, browserProfileId })),
    setWorkspaceProfile: async (id, p) => void ws.set(id, p),
    reprofilePanel: (wsId) => ({ wsId, tabs: [] }) as unknown as BrowserPanelState,
    openPanelsOn: () => [],
    settleViews: async () => true,
    stopSignIns: () => {},
    clearEphemeral: async () => {},
    clearStorage: async () => {},
    mintId: () => `bp-00000000000${++n}`,
    now: () => n,
  };
  return { service: createBrowserProfilesService(deps), profiles: () => profiles, ws };
}

const chrome = () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-')), 'chrome-sync.json');
  return createChromeSyncSettingsService({ store: createChromeSyncSettingsStore(() => file), runPass: () => {}, status: () => ({ lastSuccessAt: null, lastFailure: null }), warn: () => {} });
};

function full(extra: { command?: (c: WindowCommand) => Promise<unknown>; design?: Partial<DesignActions> } = {}) {
  const orders: WindowCommand[] = [];
  const calls: string[] = [];
  const p = profileWorld();
  const panelCall = (name: string) => (...a: unknown[]) => (calls.push(`${name}(${a.join(',')})`), { ok: true, state: { tabs: [] } });
  const opened: string[] = [];
  const gate = createBlocNavigationGate({ showConfirmation: () => {}, clearConfirmation: () => {}, open: (r) => void opened.push(r.url), newId: () => 'n1' });
  const login: LoginActions = {
    accountLoginStop: async (id) => void calls.push(`accountLoginStop(${id})`),
    accountLoginOpenUrl: async (id, url) => void calls.push(`accountLoginOpenUrl(${id},${url})`),
  };
  const design: DesignActions = {
    arm: async (w) => void calls.push(`arm(${w})`),
    disarm: async (w) => void calls.push(`disarm(${w})`),
    armed: () => false,
    poll: async () => null,
    lastPick: () => null,
    saveShot: () => '/shot.png',
    ...extra.design,
  };
  const actions = windowActions({
    profiles: p.service,
    chromeSync: chrome(),
    bloc: gate,
    login,
    design,
    command: extra.command ?? (async (c) => (orders.push(c), c.kind === 'panel-open' ? true : null)),
    accountId: async (r) => (r === 'Work' ? 'acc1' : r),
    agentBrowsing: () => [{ wsId: 'b', tabId: 't1' }],
    openExternal: async (u) => void calls.push(`openExternal(${u})`),
    revealLogs: async () => void calls.push('revealLogs'),
    panel: {
      state: () => ({ tabs: [], url: 'https://x.test' }),
      navigate: async (w, u) => (calls.push(`navigate(${w},${u})`), {}),
      back: panelCall('back'), forward: panelCall('forward'), reload: panelCall('reload'),
      tabNew: panelCall('tabNew'), tabActivate: panelCall('tabActivate'), tabClose: panelCall('tabClose'),
    },
  });
  return { actions, orders, calls, p, gate, opened };
}
const serve = (a: ReturnType<typeof full>['actions'], method: string, ...args: unknown[]) => serveWindowCall(a, { method, args });

test('parity: every window verb in the registry has an app action (a new verb with no action fails here)', () => {
  const { actions } = full();
  const missing = CLI_REGISTRY.filter((e) => isFrontendOnlyMethod(e.method) && !actions[e.method]).map((e) => `${e.noun} ${e.verb}`);
  assert.deepEqual(missing, []);
  assert.ok(CLI_REGISTRY.filter((e) => isFrontendOnlyMethod(e.method)).length > 30);
});

test('profiles: by name or id, the window\'s own refusals, and the window told to re-read', async () => {
  const f = full();
  assert.equal((await serve(f.actions, 'browserProfileCreate', 'Staging')).ok, true);
  const dup = await serve(f.actions, 'browserProfileCreate', 'staging');
  assert.ok(!dup.ok && /already|name/i.test(dup.error), JSON.stringify(dup));
  assert.equal((await serve(f.actions, 'browserProfileRename', 'Staging', 'Stage')).ok, true);
  assert.deepEqual(f.p.profiles().map((x) => x.name), ['Principal', 'Stage']);
  const main = await serve(f.actions, 'browserProfileDelete', 'Principal');
  assert.ok(!main.ok && /principal/i.test(main.error));
  const gone = await serve(f.actions, 'browserProfileDelete', 'nope');
  assert.deepEqual(gone, { ok: false, error: 'That browser profile no longer exists.' });
  assert.equal((await serve(f.actions, 'browserProfileAttach', 'b', 'ephemeral')).ok, true);
  assert.equal(f.p.ws.get('b'), 'ephemeral');
  assert.equal((await serve(f.actions, 'browserProfileAttach', 'b', 'Principal')).ok, true);
  assert.equal(f.p.ws.get('b'), undefined);
  assert.equal((await serve(f.actions, 'browserProfileDelete', 'Stage')).ok, true);
  assert.ok(f.orders.filter((o) => o.kind === 'refresh' && o.what === 'browser-profiles').length >= 5);
});

test('synchro Chrome: an invalid or duplicate site is refused with the window\'s reason', async () => {
  const f = full();
  assert.equal((await serve(f.actions, 'chromeSyncExclude', 'example.com')).ok, true);
  const dup = await serve(f.actions, 'chromeSyncExclude', 'example.com');
  assert.ok(!dup.ok && dup.error.length > 10, JSON.stringify(dup));
  const bad = await serve(f.actions, 'chromeSyncExclude', 'not a site');
  assert.ok(!bad.ok);
  const unknown = await serve(f.actions, 'chromeSyncInclude', 'other.test');
  assert.deepEqual(unknown, { ok: false, error: 'That site is not in the list.' });
  const off = await serve(f.actions, 'chromeSyncSetEnabled', false);
  assert.ok(off.ok && (off.result as { view: { enabled: boolean } }).view.enabled === false);
});

test('panel: open / close are orders to the window, navigation reaches the panel, state says whether it is open', async () => {
  const f = full();
  await serve(f.actions, 'browserShow', 'b');
  await serve(f.actions, 'browserHide', 'b');
  assert.deepEqual(f.orders, [{ kind: 'panel', wsId: 'b', open: true }, { kind: 'panel', wsId: 'b', open: false }]);
  await serve(f.actions, 'browserNavigate', 'b', 'https://x.test');
  await serve(f.actions, 'browserTabNew', 'b', null);
  assert.deepEqual(f.calls, ['navigate(b,https://x.test)', 'tabNew(b,)']);
  const st = await serve(f.actions, 'browserState', 'b');
  assert.ok(st.ok && (st.result as { open: boolean }).open === true);
});

test('design result: the window gets the pick a command polled, and the screenshot comes as a file, never inline', async () => {
  const pick = { wsId: 'b', url: 'https://x.test', title: 't', selector: 'a', html: '<a/>', styles: {}, box: { x: 0, y: 0, width: 1, height: 1 }, screenshotBase64: 'aGk=' };
  let armed = true;
  let last: typeof pick | null = null;
  const f = full({ design: { armed: () => armed, poll: async () => { armed = false; last = pick; return pick; }, lastPick: () => last } });
  const got = await serve(f.actions, 'browserDesignPoll', 'b');
  assert.ok(got.ok);
  const r = got.result as { pick: Record<string, unknown> };
  assert.equal(r.pick.screenshotPath, '/shot.png');
  assert.equal(r.pick.screenshotBase64, undefined);
  assert.equal(f.orders[0].kind, 'design-picked');
});

test('bloc: read the pending link, answer it; a stale id is a refusal', async () => {
  const f = full();
  f.gate.attempt('https://x.test/page', { processId: 1, routingId: 2 });
  const p = await serve(f.actions, 'blocNavigationPending');
  assert.ok(p.ok && (p.result as { url: string }).url === 'https://x.test/page');
  assert.equal((await serve(f.actions, 'answerBlocNavigation', 'n1', true)).ok, true);
  assert.deepEqual(f.opened, ['https://x.test/page']);
  const again = await serve(f.actions, 'answerBlocNavigation', 'n1', true);
  assert.ok(!again.ok && /no such pending link/.test(again.error));
});

test('login: the window\'s handlers, an account named by its label', async () => {
  const f = full();
  await serve(f.actions, 'accountLoginStop', 'Work');
  await serve(f.actions, 'accountLoginOpenUrl', 'acc1', 'https://claude.ai/x');
  assert.deepEqual(f.calls, ['accountLoginStop(acc1)', 'accountLoginOpenUrl(acc1,https://claude.ai/x)']);
});

test('a window that does not answer a refresh does not fail the change; one it must answer is a refusal; an unknown method says update', async () => {
  const f = full({ command: async () => { throw new Error('the Orchestra window did not answer'); } });
  assert.equal((await serve(f.actions, 'browserProfileCreate', 'X')).ok, true);
  const open = await serve(f.actions, 'browserShow', 'b');
  assert.ok(!open.ok && /did not answer/.test(open.error));
  const unknown = await serve(f.actions, 'brandNew');
  assert.ok(!unknown.ok && /update the app/.test(unknown.error));
});

test('app open-url: a URL that is not a web page is refused, never « ok » for nothing opened', async () => {
  const f = full();
  for (const url of ['file:///etc/hostname', 'javascript:alert(1)', 'not-a-url']) assert.deepEqual(await serve(f.actions, 'openExternal', url), { ok: false, error: 'not a web url' }, url);
  assert.deepEqual(f.calls, []);
  assert.equal((await serve(f.actions, 'openExternal', 'https://x.test/a')).ok, true);
  assert.deepEqual(f.calls, ['openExternal(https://x.test/a)']);
});
