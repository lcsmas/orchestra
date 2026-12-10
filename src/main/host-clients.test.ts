import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initPlatform } from './platform/index.ts';
import {
  configureHostClients, connectedClientKinds, noteClientsChanged, noteParked, noteSettled, NO_CLIENT_MESSAGE, openOnClient,
  parkedAcrossRestart, parkedRequests, reraiseParkedRequestsAsync, requireDesktopClient, bindDaemonLink, toWireOpen, slackUnreachable,
} from './host-clients.ts';
import { createAttachServer, type AttachServer } from './hostd-server.ts';
import { attachHostdClient } from './hostd-client.ts';
import { runHostOpen } from './hostd-methods.ts';
import { createSlackQuestionBridge } from './slack-question.ts';
import { formatClientsLine } from '../shared/host-clients-status.ts';

// #458 — the no-client contract. The END-TO-END arms (real keeper + real `claude` against the fake API) are the rig
// `pnpm run test:no-client` (scripts/session-budget/no-client.mjs); these are the criteria tests that run in the suite.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OWNER = 'U0OWNER';

let home = '';
let desktop = false;
let phone = false;
let slack = false;
let live: Array<{ wsId: string; requests: number }> = [];
const attached: string[] = [];
let sessions = new Set<string>();
let daemon = false;
const pushed: unknown[] = [];
const local: unknown[] = [];

function wire(attach: (ws: string) => Promise<boolean> = async (ws) => { attached.push(ws); sessions.add(ws); return true; }): void {
  configureHostClients({
    desktopAttached: () => desktop, phoneConnected: () => phone, slackConnected: () => slack,
    liveParked: () => live, reattachSession: attach, hasSession: (ws) => sessions.has(ws), home: () => home,
    isDaemon: () => daemon, pushToClient: (r) => void pushed.push(r), openLocal: async (r) => void local.push(r),
  });
}
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'host-clients-'));
  desktop = phone = slack = daemon = false;
  live = []; attached.length = 0; sessions = new Set(); pushed.length = 0; local.length = 0;
  initPlatform({ kind: 'headless-test', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => desktop, isFocused: () => false, notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {}, getUserDataDir: () => home, getLogsDir: () => home, getAppVersion: () => '0', getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s: string) => s, decryptString: (s: string) => s } as never);
  wire();
});
afterEach(() => {
  configureHostClients(null);
  fs.rmSync(home, { recursive: true, force: true });
});

// ── 1. answerable from the phone, from Slack, from a desktop that attaches later; nothing auto-denied ────────────────────────────
test('criterion 1: a permission request and an AskUserQuestion parked with no desktop are answered by the Slack owner (and only the owner), first answer wins', () => {
  const posts: string[] = [];
  const replies: string[] = [];
  const settled = new Set<string>();
  const bridge = createSlackQuestionBridge({
    filLieKeyOf: (ws) => (ws === 'w1' ? 'T:C:1' : undefined),
    postInThread: async (_k, t) => void posts.push(t),
    ownerAllows: (op) => op.user === OWNER,
    answer: (ws, id, answers) => { if (settled.has(id)) return { ok: false, error: 'already answered, or no longer pending' }; settled.add(id); replies.push(`${ws}/${id}:${JSON.stringify(answers)}`); return { ok: true }; },
    answerPermission: (ws, id, behavior) => { if (settled.has(id)) return { ok: false, error: 'already answered, or no longer pending' }; settled.add(id); replies.push(`${ws}/${id}:${behavior}`); return { ok: true }; },
    now: Date.now,
  });
  const perm = { type: 'permission-request', requestId: 'p1', name: 'Bash', title: 'Run: touch x', input: {} } as never;
  const ask = { type: 'permission-request', requestId: 'q1', name: 'AskUserQuestion', input: { questions: [{ question: 'Branch?', header: 'B', multiSelect: false, options: [{ label: 'main' }, { label: 'dev' }] }] } } as never;
  bridge.onAgentEvent('w1', perm);
  assert.equal(posts.length, 1, 'the permission is posted in the thread once');
  assert.match(posts[0], /permission/i);
  assert.equal(bridge.answerFromSlack({ key: 'T:C:1', user: 'U0COLLEAGUE', text: 'oui', ts: '1' }).outcome, 'not-owner');
  assert.deepEqual(replies, [], 'a colleague answers nothing — and nothing is denied either');
  assert.equal(bridge.answerFromSlack({ key: 'T:C:1', user: OWNER, text: 'peut-être', ts: '2' }).outcome, 'unclear');
  assert.deepEqual(replies, [], 'an unreadable reply leaves the request parked (no auto-deny)');
  assert.equal(bridge.answerFromSlack({ key: 'T:C:1', user: OWNER, text: 'oui', ts: '3' }).outcome, 'answered');
  assert.deepEqual(replies, ['w1/p1:allow']);
  bridge.onAgentEvent('w1', { type: 'answerable-resolved', kind: 'permission', requestId: 'p1' } as never); // the SDK's own settle event
  bridge.onAgentEvent('w1', ask);
  assert.equal(bridge.answerFromSlack({ key: 'T:C:1', user: OWNER, text: '2', ts: '4' }).outcome, 'answered');
  assert.match(replies[1], /"Branch\?":\["dev"\]/);
});

test('criterion 1 (phone + late desktop): the phone route allows a parked permission, the desktop attaching later is a client that re-raises — covered end to end by the rig', () => {
  const rig = fs.readFileSync(path.join(ROOT, 'scripts/session-budget/no-client.mjs'), 'utf8');
  for (const clause of ['answerable', 'waits', 'parked', 'reraised']) assert.ok(rig.includes(`${clause} `) || rig.includes(`${clause}:`), `the rig judges « ${clause} »`);
  const runner = fs.readFileSync(path.join(ROOT, 'scripts/session-budget/no-client-runner.mjs'), 'utf8');
  assert.ok(runner.includes("phone('/mobile/permission'") && runner.includes('bridge.answerFromSlack') && runner.includes('sdk.sdkPermissionReply'), 'phone, Slack and the late desktop all answer through the production routes');
});

// ── 2. parked only with no client connected ─────────────────────────────────────────────────────────────────────────────────────
test('criterion 2: a request is « parked » (what bus-status / the sidebar reads) with NO client connected, and is not while the desktop, the phone or Slack is', () => {
  live = [{ wsId: 'w1', requests: 1 }];
  assert.deepEqual(connectedClientKinds(), []);
  assert.deepEqual(parkedRequests().map((p) => p.wsId), ['w1'], 'none connected ⇒ parked');
  assert.match(formatClientsLine(connectedClientKinds(), parkedRequests()), /PARKED.*w1/);
  for (const [name, on] of [['phone', () => (phone = true)], ['slack', () => (slack = true)], ['desktop', () => (desktop = true)]] as const) {
    phone = slack = desktop = false;
    on();
    assert.deepEqual(connectedClientKinds(), [name]);
    assert.deepEqual(parkedRequests(), [], `${name} connected ⇒ not parked`);
    assert.doesNotMatch(formatClientsLine(connectedClientKinds(), parkedRequests()), /PARKED/);
  }
  phone = slack = desktop = false;
  assert.equal(parkedRequests().length, 1, 'the last client leaving parks it again');
});

// ── 3. a request parked across a daemon restart is re-raised when a client reattaches ───────────────────────────────────────────
test('criterion 3: a request parked across a restart is still « parked » with no client, and a client attaching reattaches its session (re-raise) — never denied', async () => {
  noteParked('w1', 'req-1'); // the previous host parked it
  configureHostClients(null); // …and died: the in-memory side is gone, the record is on disk
  wire();
  assert.deepEqual(parkedAcrossRestart(), ['w1']);
  assert.deepEqual(parkedRequests().map((p) => p.wsId), ['w1'], 'a request that outlived the host is parked until a client is there');
  noteClientsChanged();
  assert.deepEqual(attached, [], 'no client yet ⇒ nothing re-raised');
  desktop = true;
  noteClientsChanged();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(attached, ['w1'], 'the desktop attaching reattaches the member\'s keeper session, whose CLI redelivers the request');
  noteClientsChanged();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(attached, ['w1'], 'idempotent while the client stays attached');
  noteSettled('w1', 'req-1');
  assert.deepEqual(parkedAcrossRestart(), [], 'answered ⇒ forgotten');
});

// ── 3b. the desktop attached over #457's transport IS the client (the windowless daemon has no window: canBroadcast() is false) ──
test('criterion 3 (daemon link): an app attached to the daemon over the real attach socket counts as the desktop, its attach edge re-raises the parked session, a detach parks again', async () => {
  daemon = true;
  noteParked('w1', 'req-1');
  configureHostClients(null);
  let server: AttachServer | null = null;
  const link = bindDaemonLink(() => server?.clientCount() ?? 0);
  configureHostClients({ phoneConnected: () => false, slackConnected: () => false, reattachSession: async (ws) => { attached.push(ws); return true; }, hasSession: () => false, keeperAlive: async () => true, home: () => home, isDaemon: () => true, pushToClient: (r) => void pushed.push(r) });
  server = await createAttachServer({ socketPath: path.join(home, 'a.sock'), methods: new Map(), hostVersion: '9.9.9', subscribe: () => () => {}, onAttach: () => link.onAttach(), onDetach: () => link.onDetach() });
  try {
    assert.deepEqual(connectedClientKinds(), [], 'no app attached');
    assert.equal(requireDesktopClient(), NO_CLIENT_MESSAGE);
    assert.deepEqual((await openOnClient({ kind: 'external', url: 'https://x.test' })).ok, false, 'refused with « open Orchestra »');
    const c = await attachHostdClient({ socketPath: server.socketPath, retryMinMs: 20, retryMaxMs: 80 });
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(connectedClientKinds(), ['desktop'], 'the attached app is a client although the daemon has no window');
    assert.deepEqual(parkedRequests(), []);
    assert.equal(requireDesktopClient(), null, 'accounts login / the agent browser may run');
    assert.deepEqual(attached, ['w1'], 'the attach edge reattached the member session ⇒ the CLI redelivers the request');
    const o = await openOnClient({ kind: 'external', url: 'https://x.test' });
    assert.deepEqual(o, { ok: true, via: 'pushed' });
    c.close();
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(connectedClientKinds(), [], 'detached ⇒ no client again');
  } finally {
    await server.close();
  }
});

test('host:open frames: every OpenRequest kind is a frame #457\'s client understands, and runHostOpen runs it on the client\'s own display', () => {
  const ran: string[] = [];
  const deps = { openUrl: (u: string) => void ran.push(`url ${u}`), openPath: (p: string) => void ran.push(`path ${p}`), openLogin: (id: string, u: string) => void ran.push(`login ${id} ${u}`), reveal: (p: string) => void ran.push(`reveal ${p}`) };
  for (const req of [{ kind: 'external', url: 'https://a' }, { kind: 'path', path: '/p' }, { kind: 'reveal', path: '/r' }, { kind: 'account-login', accountId: 'acc', url: 'https://l' }] as const) {
    assert.equal(runHostOpen([toWireOpen(req)], deps), true, `${req.kind} is understood`);
  }
  assert.deepEqual(ran, ['url https://a', 'path /p', 'reveal /r', 'login acc https://l']);
});

test('criterion 3 (dead keeper): a record whose keeper is gone is dropped, not left « parked » forever', async () => {
  noteParked('gone', 'req-9');
  const raised = await (async () => { wire(async () => false); return reraiseParkedRequestsAsync('desktop'); })();
  assert.deepEqual(raised, []);
  assert.deepEqual(parkedAcrossRestart(), []);
});

test('criterion 3 (live keeper, failed reattach): the record is KEPT and retried at the next edge, never dropped while a CLI may still wait', async () => {
  noteParked('w2', 'req-2');
  configureHostClients({ reattachSession: async () => false, keeperAlive: async () => true });
  assert.deepEqual(await reraiseParkedRequestsAsync('desktop'), []);
  assert.deepEqual(parkedAcrossRestart(), ['w2']);
});

test('criterion 2 (Slack scope): with Slack connected NO request is « parked »; one in a workspace Slack cannot reach is reported separately, never hidden', () => {
  live = [{ wsId: 'filie', requests: 1 }, { wsId: 'other', requests: 1 }];
  slack = true;
  configureHostClients({ slackReaches: (ws) => ws === 'filie' });
  assert.deepEqual(parkedRequests(), [], 'Slack connected ⇒ not parked (the criterion as written)');
  assert.deepEqual(slackUnreachable().map((p) => p.wsId), ['other'], 'but Slack cannot show the workspace with no fil lié');
  assert.match(formatClientsLine(connectedClientKinds(), parkedRequests(), slackUnreachable()), /Slack cannot reach: other \(1\)/);
  phone = true;
  assert.deepEqual(slackUnreachable(), [], 'the phone reaches every workspace');
  slack = false;
  phone = false;
  assert.deepEqual(parkedRequests().map((p) => p.wsId).sort(), ['filie', 'other'], 'no client ⇒ both parked');
});

// ── 4. the grep gate classifies every UI call ────────────────────────────────────────────────────────────────────────────────────
test('criterion 4: scripts/check-host-ui-calls.mjs is CLEAN on the tree, its self-test bites, and every platform member is classified', () => {
  const clean = spawnSync(process.execPath, ['scripts/check-host-ui-calls.mjs'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /CLEAN/);
  const self = spawnSync(process.execPath, ['scripts/check-host-ui-calls.mjs', '--self-test'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(self.status, 0, self.stdout + self.stderr);
  // a new UI-touching member of the seam must be classified in the gate, or this fails
  const iface = fs.readFileSync(path.join(ROOT, 'src/main/platform/index.ts'), 'utf8');
  const members = [...iface.slice(iface.indexOf('export interface OrchestraPlatform')).matchAll(/^  (\w+)\(/gm)].map((m) => m[1]);
  const gate = fs.readFileSync(path.join(ROOT, 'scripts/check-host-ui-calls.mjs'), 'utf8');
  const NOT_UI = ['getUserDataDir', 'getLogsDir', 'getAppVersion', 'getAppMetrics', 'isEncryptionAvailable', 'getSecretBackend', 'encryptString', 'decryptString'];
  for (const m of members) assert.ok(NOT_UI.includes(m) || gate.includes(m), `platform.${m} is neither classified by the gate nor a non-UI member`);
});

test('criterion 4 (daemon): an open/reveal call is pushed to the attached desktop, refused with « open Orchestra » with none, and run locally only in the app', async () => {
  const req = { kind: 'external', url: 'https://example.com' } as const;
  assert.deepEqual(await openOnClient(req), { ok: true, via: 'local' });
  assert.equal(local.length, 1);
  daemon = true;
  const refused = await openOnClient(req);
  assert.equal(refused.ok, false);
  assert.match((refused as { error: string }).error, /open Orchestra/);
  desktop = true;
  assert.deepEqual(await openOnClient({ kind: 'path', path: '/x' }), { ok: true, via: 'pushed' });
  assert.equal(local.length, 1, 'the daemon never opens anything on its own display');
  assert.equal(pushed.length, 1);
});

// ── 5. hasAttachedUi is deleted; the spool drains with no client ─────────────────────────────────────────────────────────────────
test('criterion 5: hasAttachedUi is gone from the source and a member\'s events spool drains with no client (the old gate leaves no .cursor)', () => {
  const offenders: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name) && e.name !== 'host-clients.test.ts' && e.name !== 'fanout-hostd-wiring.test.ts' /* #845: a doesNotMatch guard that names it */ && /hasAttachedUi/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(ROOT, p));
    }
  };
  walk(path.join(ROOT, 'src'));
  assert.deepEqual(offenders, [], 'hasAttachedUi is deleted from the platform seam and its callers');
  const run = (extra: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--import', './scripts/.r2-register.mjs', 'scripts/no-client-spool-probe.mjs', ...extra], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  const ok = run([]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /"cursorWritten":true/);
  const old = run(['--old-gate']);
  assert.equal(old.status, 1, 'the #139 must-FAIL arm stays red on the old gate');
  assert.match(old.stdout, /"cursorWritten":false/);
});

// ── 6. account login / the agent browser with no client: « open Orchestra » ────────────────────────────────────────────────────────
test('criterion 6: the agent browser and the account-login window refuse with « open Orchestra » when no desktop client is attached', async () => {
  assert.equal(requireDesktopClient(), NO_CLIENT_MESSAGE);
  assert.match(NO_CLIENT_MESSAGE, /open Orchestra/);
  desktop = true;
  assert.equal(requireDesktopClient(), null);
  // the real login route over the real funnel, in a daemon host with no window (a child: the module graph needs the repo's resolve hook)
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--import', './scripts/.r2-register.mjs', 'scripts/no-client-refuse-probe.mjs'], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /open Orchestra/);
  assert.match(r.stdout, /"openedOnDaemonDisplay":0/);
  // the CLI-side checks are source-pinned: the host gates BEFORE it builds an endpoint / broadcasts the login request
  // #843 + #458: the browser call is gated where it leaves the daemon — `requestClient` refuses with « open Orchestra » when no app is attached; the panel (servePanelCall) only runs inside an app, which IS a desktop client
  const route = fs.readFileSync(path.join(ROOT, 'src/main/browser-request-route.ts'), 'utf8');
  assert.ok(/open Orchestra/.test(fs.readFileSync(path.join(ROOT, 'src/main/hostd-reverse-call.ts'), 'utf8')) && /requestClient/.test(route), 'browser: a daemon-side call with no attached app is refused by requestClient');
  const admin = fs.readFileSync(path.join(ROOT, 'src/main/accounts-admin.ts'), 'utf8');
  assert.ok(admin.indexOf('requireDesktopClient()') > 0 && admin.indexOf('requireDesktopClient()') < admin.indexOf("platform.broadcast('accounts:loginRequest'"), 'accounts login: the refusal precedes the loginRequest broadcast (rig arm login_no_ui drives the CLI)');
});
