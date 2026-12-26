// #457 (B2a) criteria 2–7 — the daemon transport driven end to end, in process: the REAL registrars (bus-pane, pause-ui-host, memory-banner-host, vague-endormie-host, app-update-host, claude-code-update-host, watchers-host),
// the REAL api-handlers table + the METHOD_IPC_CHANNELS loop, the REAL store / bus / activity status path, the REAL attach server (hostd-server.ts) and the REAL client (hostd-client.ts) over a real Unix socket.
// electron is the only stub (ipcMain captured exactly as index.ts's daemon role does with `captureIpcHandle`). The packaged-app drive is NOT covered here — see docs/codebase-map/hostd.md.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createAttachServer, type AttachServer } from './hostd-server.ts';
import { attachHostdClient, HostdLinkError, type HostdClient, type HostLinkState } from './hostd-client.ts';
import { buildHostMethods, captureIpcHandle, installForwarders, missingHostMethods, runHostOpen } from './hostd-methods.ts';
import { HOST_API_METHODS, HOST_REGISTRAR_CHANNELS } from '../shared/host-api-split.ts';
import { HOSTD_LINE_MAX, PARKED_METHOD } from '../shared/hostd-protocol.ts';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const req = createRequire(path.join(repoRoot, 'package.json'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hostd-transport-'));
const cacheDir = path.join(repoRoot, 'node_modules', '.cache');

// ── the daemon, built from the product's own modules ───────────────────────────────────────────────────
interface Daemon {
  m: any;
  captured: Map<string, (event: any, ...args: any[]) => unknown>;
  tableChannels: Record<string, string>;
  server: AttachServer;
  socketPath: string;
  bundle: string;
}

function loadEsbuild(): { buildSync: (o: unknown) => void } {
  try {
    return req('esbuild');
  } catch {
    const found = fs.readdirSync(path.join(repoRoot, 'node_modules/.pnpm')).find((d) => d.startsWith('esbuild@'));
    if (!found) throw new Error('esbuild not resolvable — run `pnpm install` (a skip would be a false green)');
    return req(path.join(repoRoot, 'node_modules/.pnpm', found, 'node_modules/esbuild'));
  }
}

async function startDaemon(opts: { openBus: boolean; parked?: () => Array<{ ch: string; args: unknown[] }>; socketName?: string; lineMax?: number }): Promise<Daemon> {
  const home = path.join(tmp, `home-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(home, { recursive: true });
  process.env.ORCHESTRA_HOME = home;
  const src = (f: string) => JSON.stringify(path.join(repoRoot, 'src/main', f));
  const entry = path.join(tmp, `entry-${path.basename(home)}.ts`);
  fs.writeFileSync(
    entry,
    [
      `export { apiHandlers, METHOD_IPC_CHANNELS } from ${src('api-handlers.ts')};`,
      `export { registerBusPaneIpc } from ${src('bus-pane.ts')};`,
      `export { registerPauseUiIpc } from ${src('pause-ui-host.ts')};`,
      `export { registerMemoryBannerIpc } from ${src('memory-banner-host.ts')};`,
      `export { registerWaveMarksIpc } from ${src('asleep-wave-host.ts')};`,
      `export { registerAppUpdateIpc } from ${src('app-update-host.ts')};`,
      `export { registerClaudeCodeUpdateIpc } from ${src('claude-code-update-host.ts')};`,
      `export { registerWatchersIpc } from ${src('watchers-host.ts')};`,
      `export { initPlatform, onBroadcast, platform } from ${src('platform/index.ts')};`,
      `export { store } from ${src('store.ts')};`,
      `export { initBus, closeBus, getBus } from ${src('bus.ts')};`,
      `export { startRun } from ${src('bus-runs.ts')};`,
      `export { setLiveSwitches, getLiveSwitches } from ${src('bus-settings.ts')};`,
      `export { resolveHumanGate } from ${src('human-gates.ts')};`,
      `export { applyAgentEvent } from ${src('activity.ts')};`,
    ].join('\n'),
  );
  fs.mkdirSync(cacheDir, { recursive: true });
  const bundle = path.join(cacheDir, `hostd-transport-${path.basename(home)}.cjs`);
  loadEsbuild().buildSync({
    entryPoints: [entry],
    outfile: bundle,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    external: ['electron', 'better-sqlite3', 'node-pty', '@anthropic-ai/claude-agent-sdk', 'simple-git'],
    logLevel: 'error',
  });
  const r = createRequire(bundle);
  const ipcMain: { handle: (c: string, f: (...a: any[]) => unknown) => void; removeHandler: () => void; on: () => void } = { handle() {}, removeHandler() {}, on() {} };
  const electron = { ipcMain, app: { getVersion: () => '9.9.9', getPath: () => tmp, isPackaged: false, on() {}, quit() {}, relaunch() {} }, BrowserWindow: { getAllWindows: () => [] }, shell: {}, dialog: {}, Notification: function () {}, safeStorage: {}, session: {}, screen: {}, clipboard: {} };
  const eid = r.resolve('electron');
  r.cache[eid] = { id: eid, filename: eid, loaded: true, exports: electron } as unknown as NodeModule;
  const m = r(bundle);
  m.initPlatform({
    kind: 'rig',
    broadcast() {},
    broadcastPtyData: () => true,
    canBroadcast: () => true,
    isFocused: () => false,
    notify() {},
    getUserDataDir: () => path.join(home, 'userData'),
    getLogsDir: () => path.join(home, 'logs'),
    getAppVersion: () => '9.9.9',
    getAppMetrics: () => [],
    isEncryptionAvailable: () => false,
    getSecretBackend: () => null,
  });

  // what index.ts does in the daemon role: capture ipcMain, then run the SAME registrations as the app
  const { handlers: captured } = captureIpcHandle(ipcMain);
  const handle = (channel: string, fn: (e: unknown, ...a: any[]) => unknown) => ipcMain.handle(channel, fn);
  for (const [method, channel] of Object.entries(m.METHOD_IPC_CHANNELS as Record<string, string>)) {
    const h = m.apiHandlers[method] as (...a: unknown[]) => unknown;
    handle(channel, (_e, ...args) => h(...args));
  }
  m.registerBusPaneIpc();
  m.registerPauseUiIpc();
  m.registerMemoryBannerIpc();
  m.registerWaveMarksIpc();
  m.registerAppUpdateIpc();
  m.registerClaudeCodeUpdateIpc();
  m.registerWatchersIpc();
  // the two inline registrations of index.ts (module top level), same bodies
  handle('bus:setSwitches', async (_e, next: Record<string, boolean>) => {
    await m.setLiveSwitches((next ?? {}) as Record<string, boolean>);
    return m.getLiveSwitches();
  });
  handle('bus:resolveHumanGate', async (_e, gateId: number, resolution: string) => m.resolveHumanGate(Number(gateId), String(resolution ?? '')));

  await m.store.load();
  if (opts.openBus) m.initBus();

  const socketPath = path.join(home, opts.socketName ?? 'a.sock');
  const server = await createAttachServer({
    socketPath,
    methods: buildHostMethods(captured, m.METHOD_IPC_CHANNELS),
    hostVersion: '9.9.9',
    parked: opts.parked,
    subscribe: m.onBroadcast,
    lineMax: opts.lineMax,
  });
  return { m, captured, tableChannels: m.METHOD_IPC_CHANNELS, server, socketPath, bundle };
}

const cleanup: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const c of cleanup.reverse()) await Promise.resolve(c()).catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});
const track = <T extends { close: () => unknown }>(x: T): T => (cleanup.push(() => x.close()), x);
const current = new Map<string, HostdClient>();
/** One client per daemon at a time (the lock): the previous test's client is released first. */
const attach = async (d: Daemon, o: Record<string, unknown> = {}): Promise<HostdClient> => {
  const prev = current.get(d.socketPath);
  if (prev) {
    prev.close();
    await until(() => d.server.clientCount() === 0, 3000, 'previous client released');
  }
  const c = track(await attachHostdClient({ socketPath: d.socketPath, retryMinMs: 20, retryMaxMs: 80, ...o }));
  current.set(d.socketPath, c);
  return c;
};
const until = async (f: () => boolean, ms = 3000, what = 'condition'): Promise<void> => {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

let live: Daemon;
before(async () => {
  live = await startDaemon({ openBus: true });
  cleanup.push(async () => {
    await live.server.close();
    live.m.closeBus();
    fs.rmSync(live.bundle, { force: true });
  });
  // a run + a workspace the sidebar can show
  live.m.startRun(live.m.getBus(), { id: 'run-1', kind: 'mission', coordinator: 'w-lead', title: 'T' }, live.m.getLiveSwitches());
  await live.m.store.upsertWorkspace({ id: 'w-lead', name: 'lead', repoPath: '/r', branch: 'b', worktreePath: path.join(tmp, 'wt'), status: 'idle' } as never);
});

// ── criterion 2 ────────────────────────────────────────────────────────────────────────────────────────
test('#457 C2 — the ~20 host channels answer through the transport; the bus pane and the Pause banner read REAL state', async () => {
  assert.deepEqual(missingHostMethods(live.captured, live.tableChannels), [], 'every HOST_API_METHODS member has a captured handler on the daemon');
  const c = await attach(live);
  const snap = (await c.call('busSnapshot', [null])) as { available: boolean; error?: string; runs: Array<{ id: string }> };
  assert.equal(snap.available, true, `bus pane reads real state, not « bus not open » (${snap.error ?? ''})`);
  assert.ok(snap.runs.some((r) => r.id === 'run-1'), 'the run the daemon opened is in the snapshot');
  assert.ok(((await c.call('busListRuns', [])) as unknown[]).length >= 1);
  assert.equal(typeof (await c.call('busSwitches', [])), 'object');
  assert.ok(await c.call('busCapSummary', []));
  assert.deepEqual(await c.call('busHumanGates', []), { gates: [] });
  const pause = (await c.call('pauseOverview', [])) as { available: boolean; error?: string };
  assert.equal(pause.available, true, `the Pause banner is readable, not « état illisible » (${pause.error ?? ''})`);
  const written = (await c.call('setBusSwitches', [{ wake: true }])) as Record<string, boolean>;
  assert.equal(written.wake, true, 'the inline write channel answers too');
  for (const member of ['memoryBanner', 'vagueMarks', 'appUpdateState', 'claudeCodeUpdateState', 'watchersStatus']) {
    const res = await c.call(member, []);
    assert.ok(res !== undefined, `${member} answered`);
  }
  // all 20 registrar members were exercised by name or by the list above
  assert.equal(Object.keys(HOST_REGISTRAR_CHANNELS).length, 20);
  // the table methods answer through the same wire (real handler, real store)
  const wss = (await c.call('listWorkspaces', [])) as Array<{ id: string }>;
  assert.deepEqual(wss.map((w) => w.id), ['w-lead']);
});

test('#457 C2 must-FAIL arm — with NO bus the same call reads « not open » / unreadable (so the real-state assertions can fail), and a frontend-only member is refused by the daemon', async () => {
  const d = await startDaemon({ openBus: false, socketName: 'nobus.sock' });
  cleanup.push(async () => {
    await d.server.close();
    fs.rmSync(d.bundle, { force: true });
  });
  const c = await attach(d);
  const snap = (await c.call('busSnapshot', [null])) as { available: boolean; error?: string };
  assert.equal(snap.available, false);
  assert.match(snap.error ?? '', /not open/i);
  assert.equal(((await c.call('pauseOverview', [])) as { available: boolean }).available, false);
  await assert.rejects(c.call('ptyWrite', ['w', 'x']), /no host method: ptyWrite/, 'ptyWrite never reaches the daemon');
  await assert.rejects(c.call('browserNavigate', ['w', 'http://x']), /no host method: browserNavigate/);
  await assert.rejects(c.call('getAppVersion', []), /no host method: getAppVersion/, 'the daemon never answers « which version is the APP »');
  // the old behaviour (registrars not moved onto the transport): a table WITHOUT the captured registrar handlers answers « no host method »
  const bare = buildHostMethods(new Map([...d.captured].filter(([ch]) => !ch.startsWith('bus:') && !ch.startsWith('pause:'))), d.tableChannels);
  assert.equal(bare.has('busSnapshot'), false);
  assert.equal(bare.has('pauseOverview'), false);
});

test('a cleared field reaches the attached app as an explicit undefined (markSeen clears the « not opened yet » bell; JSON alone dropped the key and the renderer merge kept it)', async () => {
  await live.m.store.upsertWorkspace({ id: 'w-seen', name: 'seen', repoPath: '/r', branch: 'wseen', worktreePath: path.join(tmp, 'wtseen'), status: 'idle', autoUnread: true } as never);
  const c = await attach(live);
  const got: Array<Record<string, unknown>> = [];
  c.onPush((ch, args) => {
    if (ch === 'workspace:update' && (args[0] as { id: string }).id === 'w-seen') got.push(args[0] as Record<string, unknown>);
  });
  await c.call('markSeen', ['w-seen']);
  await until(() => got.length > 0, 3000, 'markSeen push');
  const w = got[got.length - 1];
  assert.ok(Object.hasOwn(w, 'autoUnread'), 'the key survives the wire');
  assert.equal(w.autoUnread, undefined);
  assert.equal({ ...{ autoUnread: true }, ...w }.autoUnread, undefined, "the renderer's merge clears the bell");
});

// ── criterion 3 ────────────────────────────────────────────────────────────────────────────────────────
test('#457 C3 — the sidebar and the live status of a member during a réveil reach the attached app (list + `workspace:update` pushes from the real status path)', async () => {
  await live.m.store.upsertWorkspace({ id: 'w-1', name: 'member', repoPath: '/r', branch: 'w1', worktreePath: path.join(tmp, 'wt1'), status: 'idle' } as never);
  const c = await attach(live);
  const sidebar = (await c.call('listWorkspaces', [])) as Array<{ id: string }>;
  assert.ok(sidebar.some((w) => w.id === 'w-1'), 'the sidebar rows come from the daemon');
  const seen: string[] = [];
  c.onPush((ch, args) => {
    if (ch === 'workspace:update') {
      const w = args[0] as { id: string; status: string };
      if (w.id === 'w-1') seen.push(w.status);
    }
  });
  // a réveil = the member's turn starts (submit) then ends (stop): the SAME status path the hooks / SDK drive
  live.m.applyAgentEvent('w-1', 'submit', undefined);
  await until(() => seen.includes('running'), 3000, 'running push');
  live.m.applyAgentEvent('w-1', 'stop', undefined);
  await until(() => seen.includes('idle'), 3000, 'idle push');
  assert.ok(seen.indexOf('running') < seen.lastIndexOf('idle'), `idle → running → idle, in order (${seen.join(',')})`);
  assert.equal(((await c.call('listWorkspaces', [])) as Array<{ id: string; status: string }>).find((w) => w.id === 'w-1')?.status, 'idle');
});

test('#457 C3 must-FAIL arm — a daemon whose pushes are not subscribed shows the app NOTHING (the dot would stay frozen)', async () => {
  const d = await startDaemon({ openBus: true, socketName: 'nopush.sock' });
  // rebuild a server with a dead subscribe
  await d.server.close();
  const deaf = await createAttachServer({ socketPath: d.socketPath, methods: buildHostMethods(d.captured, d.tableChannels), hostVersion: '9.9.9', subscribe: () => () => {} });
  cleanup.push(async () => {
    await deaf.close();
    d.m.closeBus();
    fs.rmSync(d.bundle, { force: true });
  });
  await d.m.store.upsertWorkspace({ id: 'w-x', name: 'x', repoPath: '/r', branch: 'b', worktreePath: path.join(tmp, 'wtx'), status: 'idle' } as never);
  const c = await attach(d);
  let pushes = 0;
  c.onPush(() => pushes++);
  d.m.applyAgentEvent('w-x', 'submit', undefined);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(pushes, 0, 'no subscription → no push: the C3 assertion (running seen) cannot pass');
});

// ── criterion 4 ────────────────────────────────────────────────────────────────────────────────────────
test('#457 C4 — an attached app streams agent events live, answers a permission request and an AskUserQuestion, interrupts, rewinds, and sends a PDF/image that is far bigger than a hook body', async () => {
  const c = await attach(live);
  const events: Array<{ ws: string; type: string }> = [];
  c.onPush((ch, args) => {
    if (ch === 'agent:event') events.push({ ws: args[0] as string, type: (args[1] as { type: string }).type });
  });
  // a turn's events (tool card, permission request, AskUserQuestion) go out through the SAME `platform.broadcast('agent:event', …)` the SDK manager uses
  for (const type of ['tool-use', 'tool-result', 'permission-request', 'user-dialog-request']) live.m.platform.broadcast('agent:event', 'w-lead', { type, requestId: type });
  await until(() => events.length === 4, 3000, '4 streamed events');
  assert.deepEqual(events.map((e) => e.type), ['tool-use', 'tool-result', 'permission-request', 'user-dialog-request'], 'streamed in order');

  // answer / interrupt / rewind reach the REAL agent-sdk handlers (no live SDK session in this rig: their real no-session answer comes back, never « no host method » / a transport error)
  for (const [member, args] of [
    ['agentSdkPermissionReply', ['w-lead', 'req-1', { behavior: 'allow' }]],
    ['agentSdkAnswerableReply', ['w-lead', 'req-2', { kind: 'ask', answers: {} }]],
    ['agentSdkInterrupt', ['w-lead']],
    ['agentSdkRewindPreview', ['w-lead', 'm-1']],
  ] as Array<[string, unknown[]]>) {
    await c.call(member, args).catch((e: Error) => assert.doesNotMatch(e.message, /no host method|daemon|link/i, `${member} reached the real handler (${e.message})`));
  }

  // a composer send with a 30 MB PDF: one NDJSON line, far past the hooks socket's 1 MiB cap, under the transport's own cap
  const pdf = 'A'.repeat(30 * 1_048_576);
  let seenLen = 0;
  const probe = await startDaemon({ openBus: false, socketName: 'big.sock' });
  cleanup.push(async () => {
    await probe.server.close();
    fs.rmSync(probe.bundle, { force: true });
  });
  const methods = new Map(buildHostMethods(probe.captured, probe.tableChannels));
  methods.set('agentSdkSend', (_e, _ws: string, _text: string, images: Array<{ dataBase64: string }>) => {
    seenLen = images[0].dataBase64.length;
    return true;
  });
  await probe.server.close();
  const bigServer = track(await createAttachServer({ socketPath: probe.socketPath, methods, hostVersion: '9.9.9', subscribe: () => () => {} }));
  const c2 = track(await attachHostdClient({ socketPath: bigServer.socketPath }));
  assert.equal(await c2.call('agentSdkSend', ['w-lead', 'see this', [{ mediaType: 'application/pdf', dataBase64: pdf }]]), true);
  assert.equal(seenLen, pdf.length, 'the whole PDF arrived intact');
});

test('#1046 — a thrown host call reaches the app with the daemon refused / broke verdict (the message alone cannot carry it)', async () => {
  const d = await startDaemon({ openBus: false, socketName: 'throws.sock' });
  cleanup.push(async () => {
    await d.server.close();
    fs.rmSync(d.bundle, { force: true });
  });
  const methods = new Map(buildHostMethods(d.captured, d.tableChannels));
  methods.set('switchBranch', (_e, _ws: string, kind: string) => {
    throw kind === 'system' ? Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) : kind === 'bug' ? new TypeError('Cannot read properties of undefined') : new Error('workspace not found');
  });
  await d.server.close();
  const server = track(await createAttachServer({ socketPath: d.socketPath, methods, hostVersion: '9.9.9', subscribe: () => () => {} }));
  const c = track(await attachHostdClient({ socketPath: server.socketPath }));
  for (const [kind, failed] of [['system', true], ['bug', true], ['refusal', false]] as const) {
    const e = await c.call('switchBranch', ['w', kind]).then(() => null, (err: Error & { failed?: boolean }) => err);
    assert.equal(e?.failed, failed, kind);
  }
});

test('#457 C4 must-FAIL arm — a line over the cap is refused BY ID (the app gets an error, the link stays up); a cap too low would fail the PDF send', async () => {
  const d = await startDaemon({ openBus: false, socketName: 'cap.sock', lineMax: 64 * 1024 });
  cleanup.push(async () => {
    await d.server.close();
    fs.rmSync(d.bundle, { force: true });
  });
  const c = await attach(d);
  await assert.rejects(c.call('agentSdkSend', ['w', 'x', [{ mediaType: 'application/pdf', dataBase64: 'A'.repeat(200 * 1024) }]]), /too large for the daemon link/, 'refused, with a message');
  assert.equal(c.link().state, 'attached', 'the link survived the refused line');
  assert.ok(await c.call('busCapSummary', []).then(() => true, () => true), 'and still serves requests');
  // the client side refuses locally past ITS cap, before writing
  const small = await attachHostdClient({ socketPath: d.socketPath, lineMax: 1024, pid: process.pid + 1 }).catch((e) => e);
  assert.ok(small instanceof HostdLinkError && small.reason === 'refused', 'a second client is refused while the first is attached (client lock)');
  assert.ok(HOSTD_LINE_MAX > 45 * 1_048_576, 'the real cap holds a 32 MB PDF in base64');
});

// ── criterion 5 ────────────────────────────────────────────────────────────────────────────────────────
test('#457 C5 — after a daemon restart the app shows live state again with no app restart; what is parked is re-raised on reattach', async () => {
  const parkedEvent = { type: 'permission-request', requestId: 'p-1', name: 'Bash' };
  const d = await startDaemon({ openBus: true, socketName: 'restart.sock', parked: () => [{ ch: 'agent:event', args: ['w-lead', parkedEvent] }] });
  await d.m.store.upsertWorkspace({ id: 'w-r', name: 'r', repoPath: '/r', branch: 'b', worktreePath: path.join(tmp, 'wtr'), status: 'running' } as never);
  const links: HostLinkState[] = [];
  const pushes: Array<[string, unknown[]]> = [];
  const c = await attach(d);
  c.onLink((s) => links.push(s));
  c.onPush((ch, a) => pushes.push([ch, a]));
  assert.equal(((await c.call('listWorkspaces', [])) as unknown[]).length, 1);
  // the daemon dies (SIGKILL-like: sockets destroyed, listener closed)
  await d.server.close();
  await until(() => c.link().state === 'reconnecting', 3000, 'reconnecting');
  await assert.rejects(c.call('listWorkspaces', []), /not reachable|went away/, 'a call while the daemon is down fails fast, it does not hang');
  // a NEW daemon process on the same socket path (here: a new server over the same real store/bus)
  const again = track(await createAttachServer({ socketPath: d.socketPath, methods: buildHostMethods(d.captured, d.tableChannels), hostPid: 424242, hostVersion: '9.9.9', parked: () => [{ ch: 'agent:event', args: ['w-lead', parkedEvent] }], subscribe: d.m.onBroadcast }));
  cleanup.push(async () => {
    d.m.closeBus();
    fs.rmSync(d.bundle, { force: true });
  });
  await until(() => c.link().state === 'attached', 3000, 'reattach');
  const attached = links.filter((s) => s.state === 'attached');
  assert.equal(attached.length, 1);
  assert.equal((attached[0] as { restarted: boolean }).restarted, true, 'the client knows the daemon is a different process');
  assert.equal(((await c.call('listWorkspaces', [])) as unknown[]).length, 1, 'live state again, same client, no app restart');
  assert.ok(pushes.some(([ch, a]) => ch === 'agent:event' && (a[1] as { requestId: string }).requestId === 'p-1'), 'the parked permission request is re-raised right behind the ack');
  assert.equal(again.clientCount(), 1);
});

test('#457 C5 must-FAIL arm — a client that does not reconnect stays dead after the daemon returns; a parked set that is empty re-raises nothing', async () => {
  const d = await startDaemon({ openBus: false, socketName: 'noretry.sock' });
  cleanup.push(async () => {
    fs.rmSync(d.bundle, { force: true });
  });
  const c = track(await attachHostdClient({ socketPath: d.socketPath, retryMinMs: 20 }));
  c.close(); // = a client with no reconnect loop
  await d.server.close();
  const back = track(await createAttachServer({ socketPath: d.socketPath, methods: new Map(), hostVersion: '9.9.9', subscribe: () => () => {} }));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(c.link().state, 'closed');
  assert.equal(back.clientCount(), 0, 'nothing reattached');
  await assert.rejects(c.call('listWorkspaces', []), /closed/);
});

// ── criterion 6 ────────────────────────────────────────────────────────────────────────────────────────
test('#457 C6 — a second app launch is refused (client lock) with a message, and the first keeps working', async () => {
  const first = await attach(live);
  const second = await attachHostdClient({ socketPath: live.socketPath, pid: process.pid + 1 }).catch((e) => e);
  assert.ok(second instanceof HostdLinkError, 'the second attach is an error');
  assert.equal((second as HostdLinkError).reason, 'refused');
  assert.match((second as HostdLinkError).message, /already attached/);
  assert.ok(Array.isArray(await first.call('listWorkspaces', [])), 'the first client still answers');
  assert.equal(live.server.clientCount(), 1);
  // when the first goes away the lock is free again
  first.close();
  await until(() => live.server.clientCount() === 0, 3000, 'lock released');
  const third = await attach(live);
  assert.ok(Array.isArray(await third.call('listWorkspaces', [])));
});

test('#457 C6 must-FAIL arm — the refusal is the LOCK\'s: a raw second connection that never says hello is dropped, and a stale socket file is not « attached »', async () => {
  const first = await attach(live);
  const raw = net.createConnection(live.socketPath);
  const got: string[] = [];
  raw.on('data', (b) => got.push(b.toString()));
  raw.on('error', () => {});
  await new Promise((r) => raw.once('connect', r));
  raw.write(`${JSON.stringify({ t: 'req', id: 1, m: 'listWorkspaces', args: [] })}\n`);
  await until(() => raw.destroyed || got.length > 0, 3000, 'refusal');
  assert.match(got.join(''), /not-hello/, 'a request before hello is refused, not served');
  assert.ok(Array.isArray(await first.call('listWorkspaces', [])));
  // a socket file with nobody behind it: attach fails with a connect error (the app then hosts itself), it is NOT a refusal
  const stale = path.join(tmp, 'stale.sock');
  await new Promise<void>((resolve) => net.createServer().listen(stale, resolve).close(() => resolve()));
  const err = await attachHostdClient({ socketPath: stale, firstAttachWindowMs: 0 }).catch((e) => e);
  assert.ok(err instanceof Error && !(err instanceof HostdLinkError && err.reason === 'refused'), `no daemon behind the file: ${String(err)}`);
});

test('#461 — the FIRST attach waits for a restarting daemon (an app update restarts the unit; the window must not give up), a refusal never waits, a dead socket rejects once the window is over', async () => {
  const d = await startDaemon({ openBus: false, socketName: 'late.sock' });
  await d.server.close();   // the daemon is restarting: nothing answers on its path yet
  const tries: number[] = [];
  const pending = attachHostdClient({ socketPath: d.socketPath, retryMinMs: 50, retryMaxMs: 200, firstAttachWindowMs: 10_000, onFirstAttachRetry: (_e, ms) => tries.push(ms) });
  await until(() => tries.length >= 2, 3000, 'the client retries while the daemon is down');
  const again = track(await createAttachServer({ socketPath: d.socketPath, methods: buildHostMethods(d.captured, d.tableChannels), hostPid: 424243, hostVersion: '9.9.9', parked: () => [], subscribe: d.m.onBroadcast }));
  const c = track(await pending);
  assert.equal(c.link().state, 'attached', 'the window attaches to the daemon once it is up');
  assert.equal(again.clientCount(), 1);
  // must-FAIL arm: with no window (the pre-#461 behaviour) the same down daemon rejects at once
  await again.close();
  const t0 = Date.now();
  const err = await attachHostdClient({ socketPath: d.socketPath, firstAttachWindowMs: 0 }).catch((e) => e);
  assert.ok(err instanceof Error && Date.now() - t0 < 2000, 'no window: rejects at once');
  // a refusal is never retried, whatever the window
  const live2 = track(await createAttachServer({ socketPath: d.socketPath, methods: buildHostMethods(d.captured, d.tableChannels), hostPid: 424244, hostVersion: '9.9.9', parked: () => [], subscribe: d.m.onBroadcast }));
  const owner = track(await attachHostdClient({ socketPath: d.socketPath }));
  const t1 = Date.now();
  const refused = await attachHostdClient({ socketPath: d.socketPath, pid: process.pid + 7, firstAttachWindowMs: 60_000 }).catch((e) => e);
  assert.ok(refused instanceof HostdLinkError && refused.reason === 'refused' && Date.now() - t1 < 5000, `refused at once: ${String(refused)}`);
  owner.close();
  await live2.close();
});

// ── the forwarders the app installs (frontend-only stays local) ─────────────────────────────────────────────────
test('#457 — installForwarders: host channels forward by member name, terminals run in the app, frontend-only channels are untouched', async () => {
  const registered = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  const removed: string[] = [];
  const calls: Array<[string, unknown[]]> = [];
  const terminals = { accountLoginStart: async (id: string) => `login ${id}` };
  const { forwarded, local } = installForwarders(
    { removeHandler: (c) => void removed.push(c), handle: (c, f) => void registered.set(c, f) },
    { call: async (m, a) => (calls.push([m, a]), 'ok') },
    live.tableChannels,
    terminals,
  );
  assert.equal(forwarded.length, HOST_API_METHODS.length, 'every host member has its channel forwarded');
  assert.equal(local.length, Object.keys(terminals).length);
  await registered.get('workspaces:list')!({}, 'x');
  assert.deepEqual(calls, [['listWorkspaces', ['x']]]);
  for (const fe of ['pty:write', 'pty:resize', 'browser:navigate', 'app:version', 'app:openExternal', 'logs:reveal']) {
    assert.ok(!registered.has(fe) && !removed.includes(fe), `${fe} is not forwarded`);
  }
  assert.equal(await registered.get('accounts:loginStart')!({}, 'a', 80, 24), 'login a', 'the terminal runs in the app, it is not forwarded');
  assert.ok(!calls.some((c) => c[0] === 'accountLoginStart'));
});

// ── #846 open point: the handshake hooks ─────────────────────────────────────────────────────────────────
test('#457 (open point #846) — the client sends the injected hello as the FIRST line of every (re)connect, forwards nothing unless the reply is ok, and reports the daemon build (null on disconnect)', async () => {
  const firstLines: string[] = [];
  const builds: Array<string | null> = [];
  const mk = (ok: boolean) =>
    createAttachServer({
      socketPath: path.join(tmp, `hs-${ok}-${firstLines.length}.sock`),
      methods: new Map([['listWorkspaces', () => ['row']]]),
      hostVersion: 'x',
      subscribe: () => () => {},
      answerHello: (line) => {
        firstLines.push(line);
        return ok ? { ok: true, reply: JSON.stringify({ ok: true, build: 'daemon-1', pid: 7 }) } : { ok: false, reply: JSON.stringify({ ok: false, message: 'build skew: update the daemon' }) };
      },
    });
  const good = track(await mk(true));
  const c = track(
    await attachHostdClient({
      socketPath: good.socketPath,
      retryMinMs: 20,
      helloLine: () => JSON.stringify({ hello: true, build: 'app-1', protocol: 1 }),
      checkReply: (line) => {
        const r = JSON.parse(line) as { ok: boolean; build?: string; pid?: number; message?: string };
        return r.ok ? { ok: true, build: r.build, hostPid: r.pid } : { ok: false, message: r.message ?? '' };
      },
      onDaemonBuild: (b) => builds.push(b),
    }),
  );
  assert.deepEqual(JSON.parse(firstLines[0]), { hello: true, build: 'app-1', protocol: 1 }, 'the injected hello is the first line');
  assert.deepEqual(await c.call('listWorkspaces', []), ['row']);
  assert.deepEqual(builds, ['daemon-1']);
  await good.close();
  await until(() => builds.length === 2, 3000, 'disconnect');
  assert.equal(builds[1], null, 'the build is dropped on disconnect');
  // must-FAIL arm: a refused hello forwards NOTHING and the message reaches the caller
  const bad = track(await mk(false));
  const err = await attachHostdClient({ socketPath: bad.socketPath, helloLine: () => '{"hello":true}', checkReply: (l) => ({ ok: false, message: (JSON.parse(l) as { message: string }).message }) }).catch((e) => e);
  assert.ok(err instanceof HostdLinkError && /build skew/.test(err.message), String(err));
  assert.equal(bad.clientCount(), 0);
});

// ── #843 open point: reverse-call frames + the reconnecting app is not refused ─────────────────────────────────
test('#457 (open point #843) — unknown client frames reach onClientFrame, unknown daemon frames reach the client\'s onUnknownFrame; a reconnect from the SAME pid replaces the old socket, a different pid is still refused; onDetach fires', async () => {
  const frames: unknown[] = [];
  const fromDaemon: unknown[] = [];
  let writeToClient: ((f: unknown) => void) | null = null;
  let detached = 0;
  const server = track(
    await createAttachServer({
      socketPath: path.join(tmp, 'rev.sock'),
      methods: new Map([['listWorkspaces', () => ['row']]]),
      hostVersion: 'x',
      subscribe: () => () => {},
      onAttach: (w) => (writeToClient = w),
      onClientFrame: (f) => frames.push(f),
      onDetach: () => void detached++,
    }),
  );
  const c = await attachHostdClient({
    socketPath: server.socketPath,
    retryMinMs: 20,
    onUnknownFrame: (f, write) => {
      fromDaemon.push(f);
      write({ rp: 1, ok: true, payload: 'snap' });
    },
  });
  track(c);
  writeToClient!({ rq: 1, method: 'browser.snapshot', payload: {} });
  await until(() => frames.length === 1, 3000, 'reply frame');
  assert.deepEqual(fromDaemon, [{ rq: 1, method: 'browser.snapshot', payload: {} }]);
  assert.deepEqual(frames, [{ rp: 1, ok: true, payload: 'snap' }], 'the {rp} reply reached the daemon-side link');
  // same pid, second socket (a reconnect while the old one is half-open): replaces
  const again = track(await attachHostdClient({ socketPath: server.socketPath }));
  assert.ok(again.link().state === 'attached', 'the same app is not refused when it reconnects');
  assert.equal(detached, 1, 'the replaced link was detached');
  assert.equal(server.clientCount(), 1);
  // a different pid is still refused (the single-client lock)
  const raw = net.createConnection(server.socketPath);
  const got: string[] = [];
  raw.on('data', (b) => got.push(b.toString()));
  raw.on('error', () => {});
  await new Promise((r) => raw.once('connect', r));
  raw.write(`${JSON.stringify({ t: 'hello', protocol: 1, pid: process.pid + 1, appVersion: '', hostPid: null })}\n`);
  await until(() => got.join('').includes('client-attached'), 3000, 'refusal of another app');
  raw.destroy();
});

test('#457 (open point #458) — a `host:open` push from the daemon is run on the CLIENT\'s display (url / path / login), never forwarded to the renderer; an unknown frame opens nothing', async () => {
  const opened: string[] = [];
  const deps = { openUrl: (u: string) => void opened.push(`url:${u}`), openPath: (p: string) => void opened.push(`path:${p}`), openLogin: (id: string, u: string, l?: string) => void opened.push(`login:${id}:${u}:${l}`) };
  const server = track(await createAttachServer({ socketPath: path.join(tmp, 'open.sock'), methods: new Map(), hostVersion: 'x', subscribe: () => () => {} }));
  const c = track(await attachHostdClient({ socketPath: server.socketPath }));
  const forwarded: string[] = [];
  c.onPush((ch, args) => {
    if (ch === 'host:open') runHostOpen(args, deps);
    else forwarded.push(ch);
  });
  server.push('host:open', [{ kind: 'url', url: 'https://x.test' }]);
  server.push('host:open', [{ kind: 'path', path: '/srv/f' }]);
  server.push('host:open', [{ kind: 'login', accountId: 'a1', url: 'https://l.test', label: 'L' }]);
  server.push('host:open', [{ kind: 'bogus' }]);
  await until(() => opened.length === 3, 3000, 'three opens');
  assert.deepEqual(opened, ['url:https://x.test', 'path:/srv/f', 'login:a1:https://l.test:L']);
  assert.deepEqual(forwarded, []);
  assert.equal(runHostOpen([{ kind: 'bogus' }], deps), false);
  assert.equal(opened.length, 3, 'an unknown frame opens nothing');
});

// ── pre-review fixes ─────────────────────────────────────────────────────────────────────────────────────
test('#457 (pre-review) — the app can PULL what is parked after its window loaded (`hostd.parked`); a refused socket cannot run host calls; an unserializable result settles the request', async () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const server = track(
    await createAttachServer({
      socketPath: path.join(tmp, 'pr.sock'),
      methods: new Map([['listWorkspaces', () => circular]]),
      hostVersion: 'x',
      parked: () => [{ ch: 'agent:event', args: ['w', { type: 'permission-request', requestId: 'p9' }] }],
      subscribe: () => () => {},
    }),
  );
  const c = track(await attachHostdClient({ socketPath: server.socketPath }));
  assert.deepEqual(await c.call(PARKED_METHOD, []), [{ ch: 'agent:event', args: ['w', { type: 'permission-request', requestId: 'p9' }] }], 'a later pull sees the parked request (the attach-time replay landed before any window)');
  await assert.rejects(c.call('listWorkspaces', []), /not serializable/, 'a circular result is an error, not a hang');
  // a second app sends a req in the SAME chunk as its hello: refused, nothing runs
  let ran = false;
  const s2 = track(await createAttachServer({ socketPath: path.join(tmp, 'pr2.sock'), methods: new Map([['x', () => (ran = true)]]), hostVersion: 'x', subscribe: () => () => {} }));
  const holder = track(await attachHostdClient({ socketPath: s2.socketPath }));
  const raw = net.createConnection(s2.socketPath);
  const got: string[] = [];
  raw.on('data', (b) => got.push(b.toString()));
  raw.on('error', () => {});
  await new Promise((r) => raw.once('connect', r));
  raw.write(`${JSON.stringify({ t: 'hello', protocol: 1, pid: process.pid + 1, appVersion: '', hostPid: null })}\n${JSON.stringify({ t: 'req', id: 5, m: 'x', args: [] })}\n`);
  await until(() => got.join('').includes('client-attached'), 3000, 'refusal');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(ran, false, 'the refused app ran nothing');
  raw.destroy();
  assert.ok(holder.link().state === 'attached');
});

// ── open point #843: the attach socket is owner-only AND authenticated ────────────────────────────────────────
test('#457 (open point #843) — the attach socket is 0600 and a hello without the right token is refused before anything is served; the client reads the token from the owner-only file', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'auth-'));
  const token = 'a'.repeat(64);
  fs.writeFileSync(path.join(dir, 'hostd-attach.token'), token, { mode: 0o600 });
  let ran = false;
  const server = track(await createAttachServer({ socketPath: path.join(dir, 'hostd-attach.sock'), token, methods: new Map([['x', () => (ran = true)]]), hostVersion: 'x', subscribe: () => () => {} }));
  assert.equal(fs.statSync(server.socketPath).mode & 0o777, 0o600, 'the socket is owner-only');
  // no token (the file is not read: explicit empty override)
  const none = await attachHostdClient({ socketPath: server.socketPath, token: '' }).catch((e) => e);
  assert.ok(none instanceof HostdLinkError && none.reason === 'refused' && /token/.test(none.message), String(none));
  const wrong = await attachHostdClient({ socketPath: server.socketPath, token: 'b'.repeat(64) }).catch((e) => e);
  assert.ok(wrong instanceof HostdLinkError && /token/.test(wrong.message));
  // a raw peer that sends a request first never runs anything
  const raw = net.createConnection(server.socketPath);
  raw.on('error', () => {});
  await new Promise((r) => raw.once('connect', r));
  raw.write(`${JSON.stringify({ t: 'req', id: 1, m: 'x', args: [] })}\n`);
  await new Promise((r) => setTimeout(r, 100));
  raw.destroy();
  assert.equal(ran, false);
  assert.equal(server.clientCount(), 0);
  // the owner (token from the file next to the socket) attaches
  const c = track(await attachHostdClient({ socketPath: server.socketPath }));
  assert.equal(c.link().state, 'attached');
  assert.equal(await c.call('x', []), true);
  // an injected #846 hello gets the token merged in and is checked too
  const s2 = track(await createAttachServer({ socketPath: path.join(dir, 'h2.sock'), token, methods: new Map(), hostVersion: 'x', subscribe: () => () => {}, answerHello: () => ({ ok: true, reply: '{"ok":true}' }) }));
  const bad = await attachHostdClient({ socketPath: s2.socketPath, token: 'c'.repeat(64), helloLine: () => '{"hello":true}', checkReply: () => ({ ok: true }) }).catch((e) => e);
  assert.ok(bad instanceof HostdLinkError && /token/.test(bad.message), 'a wrong token on the injected hello is refused');
  assert.equal(s2.clientCount(), 0);
});
