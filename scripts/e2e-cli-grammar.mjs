// #904 (CLI 1/10, spec #890) — THE composed rig of the generated CLI grammar: the BUILT CLI (dist-electron/cli.js) → a unix socket serving the REAL `/call` route
// (dispatchCallRequest: session-key registry, registry check, the REAL apiHandlers table, the call journal) → the REAL store + workspaces modules. No window, no claude, zero tokens:
// a fake Anthropic API is the only network peer and the `zero_tokens` clause asserts it saw nothing. Later tickets (#896, #899–#902…) add their clauses here with the same `clause()`.
// Run (after `pnpm run build:cli`): node --experimental-strip-types --no-warnings --import ./scripts/.r2-register.mjs scripts/e2e-cli-grammar.mjs [tree]  → one JSON, RC 0 = every clause ok
//   CLI_GRAMMAR_TREE=<tree>  runs the SAME script over another source tree (cli-grammar-mutants.mjs: a copy with ONE rule broken); the CLI bundle is always <repo>/dist-electron/cli.js.
// #903: HOST_ROLE=app|hostd — under `hostd` this process BECOMES the daemon of the scratch home (host-role.mjs enterHostdInProcess) and the CLI talks to the DAEMON's own hooks socket (its pointer file), not the rig's stand-in server; a tree with no daemon reads VOID (exit 3). Result line: `HOST-ROLE rig=cli-grammar …`.
// Clauses: help · json · create · archive · rename · reorder · reparent · seen_unread · inbox · target · journal · journal_filters · self_approval · run_pause_resume · gate_resolve · fleet_reads · zero_tokens · daemon_host (hostd only)
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkScratch } from './.scratch-guard.mjs';
import { roleFromEnv, emitRoleLine, voidExit, enterHostdInProcess, pointerSocket, witness, HostdAbsent } from './lib/host-role.mjs';

const RIG = 'cli-grammar';
const { role, client } = roleFromEnv();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TREE = path.resolve(process.env.CLI_GRAMMAR_TREE ?? process.argv[2] ?? REPO);
const BASE = process.env.E2E_HOME ?? path.join(process.env.TMPDIR ?? os.tmpdir(), 'e2e-cli-grammar');
const home = path.join(BASE, 'h-' + process.pid);
const g = checkScratch(home, BASE);
if (!g.ok) { console.log(JSON.stringify({ ok: false, error: `SAFETY: ${g.clause} ${g.detail}` })); process.exit(3); }
fs.rmSync(home, { recursive: true, force: true });
fs.mkdirSync(path.join(home, '.orchestra'), { recursive: true });
const CLI = process.env.CLI_GRAMMAR_CLI ? path.resolve(process.env.CLI_GRAMMAR_CLI) : path.join(REPO, 'dist-electron', 'cli.js'); // CLI_GRAMMAR_CLI: a CLI bundle built from a mutant tree (cli-surface-roles: a refusal that lives in the CLI front)
if (!fs.existsSync(CLI)) { console.log(JSON.stringify({ ok: false, error: `${CLI} missing — pnpm run build:cli` })); process.exit(3); }
for (const k of Object.keys(process.env)) if (/^(ORCHESTRA_|CLAUDE_CONFIG_DIR|CLAUDECODE|CLAUDE_CODE_|ANTHROPIC_)/.test(k)) delete process.env[k];
process.env.ORCHESTRA_AGENT_TMP_BASE = 'off';
process.env.ORCHESTRA_HOME = path.join(home, '.orchestra');
process.env.HOME = home;

// ── the fake Anthropic API: zero tokens. Anything that reaches it is counted; the clause asserts none did.
let apiHits = 0;
const api = http.createServer((req, res) => { apiHits++; res.statusCode = 500; res.end('{}'); });
await new Promise((r) => api.listen(0, '127.0.0.1', r));
const apiUrl = `http://127.0.0.1:${api.address().port}`;
process.env.ANTHROPIC_BASE_URL = apiUrl;

const { initPlatform } = await import(`${TREE}/src/main/platform/index.ts`);
initPlatform({
  kind: 'headless-e2e-cli-grammar', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => home, getLogsDir: () => `${home}/logs`, getAppVersion: () => '0.0.0-e2e-cli-grammar', getAppMetrics: () => [],
  isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});
const { store } = await import(`${TREE}/src/main/store.ts`);
await store.load?.();
let daemon = null;
if (role === 'hostd') {
  try {
    if (client === 'attached') throw new HostdAbsent('HOST_CLIENT=attached is not a mode of this rig (the CLI talks to the daemon alone)');
    daemon = await enterHostdInProcess({ repo: TREE, home: path.join(home, '.orchestra') });
  } catch (e) {
    if (e instanceof HostdAbsent) { api.close(); voidExit(RIG, role, client, e.message); }
    throw e;
  }
}
const { dispatchCallRequest } = await import(`${TREE}/src/main/call-route-host.ts`);
const { registerSessionKey } = await import(`${TREE}/src/main/session-identity-host.ts`);
const { CLI_REGISTRY } = await import(`${TREE}/src/shared/cli-registry.ts`);
const { renderNounHelp, renderVerbHelp, renderGrammarOverview } = await import(`${TREE}/src/shared/cli-grammar.ts`);
const { inboxFilePath } = await import(`${TREE}/src/main/inbox-tray.ts`);

// The socket: the route the app's hooks server adds, nothing else.
const sock = role === 'hostd' ? pointerSocket(path.join(home, '.orchestra')) : path.join(home, 'orch.sock');
const server = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', async () => {
    let out = {};
    try { out = req.url === '/call' ? await dispatchCallRequest(JSON.parse(data || '{}')) : {}; } catch (e) { out = { ok: false, error: String(e?.message ?? e) }; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(out));
  });
});
if (role === 'app') await new Promise((r) => server.listen(sock, r));

const cli = (args, env = {}, stdin = '') => new Promise((resolve) => {
  const child = execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, HOME: home, ORCHESTRA_HOME: process.env.ORCHESTRA_HOME, ORCHESTRA_SOCK: sock, ANTHROPIC_BASE_URL: apiUrl, NO_COLOR: '1', ...env }, cwd: home, encoding: 'utf8' },
    (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
  child.stdin.end(stdin);
});
const json = (r) => { try { return JSON.parse(r.stdout); } catch { return undefined; } };
const journalFile = path.join(process.env.ORCHESTRA_HOME, 'call-journal.jsonl');
const journal = () => (fs.existsSync(journalFile) ? fs.readFileSync(journalFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const ws = (id) => store.getWorkspace(id);

const clauses = [];
const clause = (name, ok, detail = {}) => clauses.push({ clause: name, ok: !!ok, ...detail });

// A write command through the BUILT CLI, with the journal delta it must leave: exactly one line of `method` with `outcome` (c-journal). A read: zero.
const journalChecks = [];
async function run(args, { env, method, outcome = 'ok', read = false } = {}) {
  const before = journal();
  const r = await cli(args, env);
  const after = journal();
  const delta = after.slice(before.length);
  const okDelta = read ? delta.length === 0 : delta.length === 1 && delta[0].method === method && delta[0].outcome === outcome;
  journalChecks.push({ args: args.join(' '), read, okDelta, delta: delta.length });
  return { ...r, line: delta[0], delta: delta.length };
}

// ── help (criterion 1): the CLI prints exactly what the registry generates
{
  const top = await cli(['--help']);
  const noun = await cli(['workspace', '--help']);
  const verbs = CLI_REGISTRY.filter((e) => e.noun === 'workspace');
  const verbHelp = await cli(['workspace', 'archive', '--help']);
  clause('help',
    top.code === 0 && top.stdout.includes(renderGrammarOverview()) && /^\s+workspace\s/m.test(top.stdout) && /^\s+log\s/m.test(top.stdout) &&
    noun.code === 0 && noun.stdout.startsWith(renderNounHelp('workspace')) && verbs.every((e) => noun.stdout.includes(e.verb) && noun.stdout.includes(e.help)) &&
    verbHelp.code === 0 && verbHelp.stdout === renderVerbHelp('workspace', 'archive') && /<target>\s+workspace \(required\)/.test(verbHelp.stdout),
    { verbs: verbs.length });
}

// ── create (scratch) + list
const mk = await run(['workspace', 'create-scratch', '--json'], { method: 'createScratchWorkspace' });
const A = json(mk);
const mkB = await run(['workspace', 'create-scratch', '--json'], { method: 'createScratchWorkspace' });
const B = json(mkB);
const mkO = await run(['workspace', 'create-scratch', '--delegates', '--json'], { method: 'createScratchWorkspace' });
const O = json(mkO);
const list = await run(['workspace', 'list', '--json'], { read: true });
const listed = json(list);
clause('create',
  A?.id && B?.id && O?.id && ws(A.id)?.kind === 'scratch' && ws(B.id)?.kind === 'scratch' && ws(O.id)?.kind === 'scratch' && ws(O.id)?.delegates === true && !ws(A.id)?.delegates &&
  Array.isArray(listed) && [A.id, B.id, O.id].every((id) => listed.some((w) => w.id === id)),
  { a: A?.id?.slice(0, 8), o: O?.id?.slice(0, 8) });
const a8 = A.id.slice(0, 8);

// The caller: A is a live session the host vouches for (ADR 0008); the CLI sends {id, key}, the host resolves it.
registerSessionKey(A.id, 'key-of-A-0123456789');
const asA = { ORCHESTRA_WS_ID: A.id, ORCHESTRA_SESSION_KEY: 'key-of-A-0123456789' };

// ── archive / unarchive: by id, by branch name, by handle (criterion 4: the host resolves any of them)
const arcId = await run(['workspace', 'archive', B.id], { method: 'archiveWorkspace', env: asA });
const archivedById = ws(B.id)?.archived === true;
const unarcBranch = await run(['workspace', 'unarchive', ws(B.id).branch], { method: 'unarchiveWorkspace' });
const unarchivedByBranch = !ws(B.id)?.archived;
const arcHandle = await run(['workspace', 'archive', B.id.slice(0, 8), '--json'], { method: 'archiveWorkspace' });
const archivedByHandle = ws(B.id)?.archived === true;
await run(['workspace', 'unarchive', B.id], { method: 'unarchiveWorkspace' });
clause('archive', arcId.code === 0 && archivedById && unarcBranch.code === 0 && unarchivedByBranch && arcHandle.code === 0 && archivedByHandle && !ws(B.id)?.archived,
  { byId: archivedById, byBranch: unarchivedByBranch, byHandle: archivedByHandle });

// ── rename
// #905: `workspace rename` is the legacy #383 verb (the caller's authority), so the registry's renameBranch is driven on /call directly.
const before_ren = journal().length;
const ren = await new Promise((resolve) => { const req = http.request({ socketPath: sock, path: '/call', method: 'POST' }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(JSON.parse(d))); }); req.end(JSON.stringify({ method: 'renameBranch', args: ['grammar-renamed'], target: A.id })); });
clause('rename', ren.ok === true && journal().length === before_ren + 1 && ws(A.id)?.branch === 'grammar-renamed', { branch: ws(A.id)?.branch, error: String(ren.error ?? '').slice(0, 200) });

// ── reorder
const idsBefore = store.workspaces.map((w) => w.id);
const wanted = [O.id, B.id, A.id];
const reo = await run(['workspace', 'reorder', ...wanted], { method: 'reorderWorkspaces' });
const order = store.workspaces.map((w) => w.id).filter((id) => wanted.includes(id));
clause('reorder', reo.code === 0 && order.join() === wanted.join() && idsBefore.length === store.workspaces.length, { order: order.map((x) => x.slice(0, 8)) });

// ── reparent: under --parent, then back to top-level
const rep = await run(['workspace', 'reparent', B.id, '--parent', O.id], { method: 'setWorkspaceParent' });
const underO = ws(B.id)?.parentId === O.id;
const top = await run(['workspace', 'reparent', B.id], { method: 'setWorkspaceParent' });
clause('reparent', rep.code === 0 && underO && top.code === 0 && ws(B.id)?.parentId === undefined, { underO, stderr: (rep.stderr + top.stderr).slice(0, 200) });

// ── seen / unread
const un = await run(['workspace', 'unread', A.id], { method: 'setUnread' });
const markedUnread = ws(A.id)?.markedUnread === true;
await store.upsertWorkspace({ ...ws(A.id), autoUnread: true });
const seenBefore = ws(A.id)?.autoUnread === true;
const seen = await run(['workspace', 'seen', A.id], { method: 'markSeen' });
const clearedAuto = !ws(A.id)?.autoUnread;
const un2 = await run(['workspace', 'unread', A.id, '--unread=false'], { method: 'setUnread' });
clause('seen_unread', un.code === 0 && markedUnread && seenBefore && seen.code === 0 && clearedAuto && un2.code === 0 && !ws(A.id)?.markedUnread, { markedUnread, clearedAuto });

// ── inbox: list (read), refuse (state), release / release-all (the host's own outcome, no live session here)
const blk = (from, body) => `[Message from ${from}]\n${body}\n`;
fs.mkdirSync(path.dirname(inboxFilePath(A.id)), { recursive: true });
const seedInbox = (texts) => fs.writeFileSync(inboxFilePath(A.id), serializeInboxBlocks(texts));
const { readInbox } = await import(`${TREE}/src/main/inbox-tray.ts`);
const { serializeInboxBlocks } = await import(`${TREE}/src/shared/inbox-blocks.ts`);
seedInbox([blk('peer-one', 'first held message'), blk('peer-two', 'second held message')]);
const parked = readInbox(A.id);
const inboxList = await run(['workspace', 'inbox', A.id, '--json'], { read: true });
const listedBlocks = json(inboxList);
const refuseText = parked[0]?.text ?? '';
const refuse = await run(['workspace', 'inbox-refuse', A.id, refuseText], { method: 'refuseInboxMessage' });
const afterRefuse = readInbox(A.id);
const rel = await run(['workspace', 'inbox-release', A.id, afterRefuse[0]?.text ?? 'x', '--json'], { method: 'releaseInboxMessage', outcome: 'refused' });
const gone = await run(['workspace', 'inbox-refuse', A.id, 'a message nobody parked'], { method: 'refuseInboxMessage', outcome: 'refused' });
const relAll = await run(['workspace', 'inbox-release-all', A.id, '--json'], { method: 'releaseAllInboxMessages', outcome: 'refused' });
clause('inbox',
  parked.length === 2 && Array.isArray(listedBlocks) && listedBlocks.length === 2 &&
  refuse.code === 0 && afterRefuse.length === 1 && afterRefuse[0].text !== refuseText &&
  // no live session here: the host's own `not-delivered` is a REFUSAL (exit 1, reason on stderr, a `refused` journal line), the block stays parked
  rel.code === 1 && /not-delivered/.test(rel.stderr) && rel.stdout === '' && rel.line?.outcome === 'refused' && /not-delivered/.test(rel.line?.reason ?? '') && readInbox(A.id).length === 1 &&
  gone.code === 1 && /gone/.test(gone.stderr) &&
  relAll.code === 1 && /not-delivered/.test(relAll.stderr) && /released 0/.test(relAll.stderr) && readInbox(A.id).length === 1,
  { parked: parked.length, afterRefuse: afterRefuse.length, rel: rel.stderr.trim(), relAll: relAll.stderr.trim() });

// ── target (criterion 4): refused without one — by the CLI, and by the host when the CLI is bypassed; unknown / ambiguous refused
const before = journal().length;
const noTarget = await cli(['workspace', 'archive']);
const cliRefused = noTarget.code !== 0 && /target/i.test(noTarget.stderr) && journal().length === before && !ws(A.id)?.archived;
const hostRefused = await new Promise((resolve) => {
  const body = JSON.stringify({ method: 'archiveWorkspace', args: [] });
  const req = http.request({ socketPath: sock, path: '/call', method: 'POST' }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(JSON.parse(d))); });
  req.end(body);
});
const hostLine = journal().at(-1);
const unknown = await run(['workspace', 'archive', 'no-such-workspace'], { method: 'archiveWorkspace', outcome: 'refused' });
const notAMethod = await new Promise((resolve) => {
  const req = http.request({ socketPath: sock, path: '/call', method: 'POST' }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(JSON.parse(d))); });
  req.end(JSON.stringify({ method: 'noSuchHostMethod', args: ['x'], target: A.id }));
});
clause('target',
  cliRefused && hostRefused.ok === false && /target/i.test(hostRefused.error) && hostLine?.method === 'archiveWorkspace' && hostLine?.outcome === 'refused' &&
  unknown.code === 1 && /unknown workspace/.test(unknown.stderr) && !!ws(A.id) &&
  notAMethod.ok === false && /unknown method/.test(notAMethod.error) && !!ws(A.id),
  { cliRefused, host: hostRefused.error?.slice(0, 80) });

// ── json (criterion 3): ONE JSON value on every command, a failure exits non-zero with the reason on stderr
const jsonCmds = [['workspace', 'list', '--json'], ['workspace', 'inbox', A.id, '--json'], ['workspace', 'seen', A.id, '--json'], ['workspace', 'unread', A.id, '--unread=false', '--json'], ['log', 'calls', '--json']];
const jsonOk = [];
for (const c of jsonCmds) { const r = await cli(c); let one = false; try { JSON.parse(r.stdout); one = r.stdout.trim().split('\n').length === 1 || r.stdout.trim().startsWith('['); } catch { /* not JSON */ } jsonOk.push(r.code === 0 && one); }
const failJson = await cli(['workspace', 'archive', 'nope-nope', '--json']);
const failText = await cli(['workspace', 'bogus-verb']);
const failUsage = await cli(['workspace', 'reorder']);
const noHost = await new Promise((resolve) => execFile(process.execPath, [CLI, 'workspace', 'list'], { env: { PATH: process.env.PATH, HOME: home, ORCHESTRA_HOME: path.join(home, 'nowhere'), ORCHESTRA_SOCK: path.join(home, 'gone.sock'), ORCHESTRA_NO_HOSTD_START: '1' }, cwd: home, encoding: 'utf8', timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr })));
clause('json', jsonOk.every(Boolean) && failJson.code !== 0 && failJson.stderr.trim().length > 0 && failJson.stdout === '' && failText.code !== 0 && /unknown verb/.test(failText.stderr) && failUsage.code !== 0 && /<workspaces>/.test(failUsage.stderr) && noHost.code !== 0 && noHost.stderr.trim().length > 0,
  { jsonOk, failJson: failJson.code, noHost: noHost.code });

// ── journal (criterion 5): one line per write (time, host-resolved caller, method, target, ok/refused + reason), none per read
const lines = journal();
const forged = await run(['workspace', 'archive', B.id], { env: { ORCHESTRA_WS_ID: O.id, ORCHESTRA_SESSION_KEY: 'a-forged-key' }, method: 'archiveWorkspace', outcome: 'refused' });
const noKey = await run(['workspace', 'archive', B.id], { env: { ORCHESTRA_WS_ID: O.id }, method: 'archiveWorkspace', outcome: 'refused' }); // an agent id with no key is never the human
const lineArc = lines.find((l) => l.method === 'archiveWorkspace' && l.caller === A.id);
const lineRefused = lines.find((l) => l.method === 'archiveWorkspace' && l.outcome === 'refused' && /unknown workspace/.test(l.reason ?? ''));
clause('journal',
  journalChecks.every((c) => c.okDelta) && lines.length > 10 &&
  !!lineArc && lineArc.target === B.id && typeof lineArc.at === 'number' && Math.abs(Date.now() - lineArc.at) < 600_000 &&
  !!lineRefused && noKey.code !== 0 && noKey.line?.caller === null && ws(B.id)?.archived !== true && forged.code !== 0 && forged.line?.caller === null && /vouch/.test(forged.line?.reason ?? '') && ws(B.id)?.archived !== true &&
  lines.every((l) => !JSON.stringify(l).includes('key-of-A')),
  { lines: lines.length, badDelta: journalChecks.filter((c) => !c.okDelta).map((c) => c.args) });

// ── journal filters: `orchestra log calls --ws X --since D`
const all = json(await cli(['log', 'calls', '--json']));
const byA = json(await cli(['log', 'calls', '--ws', a8, '--json']));
const byAFull = json(await cli(['log', 'calls', '--ws', A.id, '--json']));
const since1h = json(await cli(['log', 'calls', '--since', '1h', '--json']));
const sinceFuture = json(await cli(['log', 'calls', '--since', new Date(Date.now() + 3_600_000).toISOString(), '--json']));
const humanText = await cli(['log', 'calls', '--ws', a8]);
const badSince = await cli(['log', 'calls', '--since', 'yesterday-ish']);
clause('journal_filters',
  Array.isArray(all) && all.length === journal().length && byA.length > 0 && byA.length < all.length && byA.every((l) => l.caller === A.id || l.target === A.id) && byA.length === byAFull.length &&
  since1h.length === all.length && sinceFuture.length === 0 && humanText.code === 0 && /archiveWorkspace/.test(humanText.stdout) && badSince.code !== 0,
  { all: all?.length, byA: byA?.length, since1h: since1h?.length, future: sinceFuture?.length });

// ── #901 fleet nouns: run pause/resume + gate resolve through the BUILT CLI → the REAL /call route → the REGISTRAR handlers the window uses (recordHostChannels, host-method-table.ts)
const { ipcMain } = await import('electron');
const { recordHostChannels } = await import(`${TREE}/src/main/host-method-table.ts`);
const busMod = await import(`${TREE}/src/main/bus.ts`);
const busRuns = await import(`${TREE}/src/main/bus-runs.ts`);
const { registerBusPaneIpc } = await import(`${TREE}/src/main/bus-pane.ts`);
const { registerPauseUiIpc } = await import(`${TREE}/src/main/pause-ui-host.ts`);
const { humanGateResolveHandler } = await import(`${TREE}/src/main/human-gates.ts`);
const { DEFAULT_BUS_SWITCHES } = await import(`${TREE}/src/shared/bus-switches.ts`);
busMod.initBus();
const db = busMod.getBus();
if (!db || !String(busMod.busPath()).startsWith(home)) { console.log(JSON.stringify({ ok: false, error: `SAFETY: bus resolved outside scratch: ${busMod.busPath?.()}` })); process.exit(2); }
const windowChannels = new Map();   // the channels the app (window) invokes: the SAME ones `/call` resolves
{ const orig = ipcMain.handle; ipcMain.handle = (ch, fn) => { windowChannels.set(ch, fn); }; try { recordHostChannels(ipcMain, () => { registerBusPaneIpc(); registerPauseUiIpc(); ipcMain.handle('bus:resolveHumanGate', humanGateResolveHandler); }); } finally { ipcMain.handle = orig; } }
const windowCall = (channel, ...args) => windowChannels.get(channel)(undefined, ...args);   // what the window's button invokes (preload ipcRenderer.invoke)

const PAUSE_ON = { ...DEFAULT_BUS_SWITCHES, pause: true };
const scratchRun = async (label) => {
  const r = json(await cli(['workspace', 'create-scratch', '--delegates', '--json']));
  if (!busRuns.getRun(db, r.id)) busRuns.startRun(db, { id: r.id, kind: 'mission', coordinator: r.id, title: label }, PAUSE_ON);
  return r.id;
};
// The pause state as the bus holds it, ids and clocks erased: the run's pause columns + the roster rows.
const pauseState = (runId) => {
  const row = db.prepare('SELECT paused_at, paused_by, pause_mode, pause_trap_at, pause_deadline_at, resume_started_at, held_at FROM runs WHERE id = ?').get(runId) ?? {};
  const members = db.prepare('SELECT role, pause_confirmed_at, released_at, released_by FROM pause_members WHERE run_id = ? ORDER BY ws_id').all(runId);
  const t = (v) => (v === null || v === undefined ? null : true);
  return { paused: t(row.paused_at), by: row.paused_by, mode: row.pause_mode, trap: t(row.pause_trap_at), deadline: t(row.pause_deadline_at), resume: t(row.resume_started_at), held: t(row.held_at), members: members.map((m) => ({ role: m.role, confirmed: t(m.pause_confirmed_at), released: t(m.released_at), by: m.released_by })) };
};

const RUN_CLI = await scratchRun('cli-run');
const RUN_WIN = await scratchRun('window-run');
const cliPause = await run(['run', 'pause', RUN_CLI, 'soft', '--json'], { method: 'pausePause' });
const winPause = await windowCall('pause:pause', RUN_WIN, 'soft');
const cliAfterPause = pauseState(RUN_CLI);
const winAfterPause = pauseState(RUN_WIN);
const cliResume = await run(['run', 'resume', RUN_CLI, '--json'], { method: 'pauseResume' });
const winResume = await windowCall('pause:resume', RUN_WIN);
const cliAfterResume = pauseState(RUN_CLI);
const winAfterResume = pauseState(RUN_WIN);
const cliOverview = await run(['run', 'overview', '--json'], { read: true });
const cliPauseJson = json(cliPause);
clause('run_pause_resume',
  cliPause.code === 0 && cliPause.delta === 1 && cliPause.line?.target === RUN_CLI && cliResume.delta === 1 && cliResume.line?.method === 'pauseResume' && cliPauseJson?.outcome === winPause.outcome && cliPauseJson?.actor === winPause.actor && cliPauseJson?.runId === RUN_CLI &&
  cliAfterPause.paused === true && cliAfterPause.mode === 'soft' && JSON.stringify(cliAfterPause) === JSON.stringify(winAfterPause) &&
  cliResume.code === 0 && json(cliResume)?.outcome === winResume.outcome && JSON.stringify(cliAfterResume) === JSON.stringify(winAfterResume) && JSON.stringify(cliAfterResume) !== JSON.stringify(cliAfterPause) &&
  cliOverview.code === 0 && json(cliOverview) !== undefined,
  { pause: cliPauseJson?.outcome, win: winPause.outcome, afterPause: cliAfterPause, afterResume: cliAfterResume, winAfterPause, winAfterResume });

// gate resolve: a human gate the window's Asks shows (`busHumanGates`), closed by `orchestra gate resolve`
const GATE_RUN = await scratchRun('gate-run');
const gateId = busMod.openGate(db, GATE_RUN, GATE_RUN, 'ship it?', 'human');
const asksBefore = (await windowCall('bus:humanGates')).gates.map((g) => g.id ?? g.gateId);
const cliGates = json(await run(['gate', 'list', '--json'], { read: true }));
const gateRes = await run(['gate', 'resolve', String(gateId), 'yes, ship', '--json'], { method: 'resolveHumanGate' });
const asksAfter = (await windowCall('bus:humanGates')).gates.map((g) => g.id ?? g.gateId);
const gateRow = db.prepare('SELECT resolution, resolved_by FROM decision_gates WHERE id = ?').get(gateId);
const again = await run(['gate', 'resolve', String(gateId), 'no, stop'], { method: 'resolveHumanGate', outcome: 'refused' });
clause('gate_resolve',
  asksBefore.includes(gateId) && Array.isArray(cliGates?.gates) && cliGates.gates.some((g) => (g.id ?? g.gateId) === gateId) &&
  gateRes.code === 0 && gateRes.delta === 1 && again.line?.outcome === 'refused' && json(gateRes)?.ok === true && !asksAfter.includes(gateId) && gateRow?.resolved_by === 'human' && gateRow?.resolution === 'yes, ship' &&
  again.code !== 0 && /not-open/.test(again.stderr) && db.prepare('SELECT resolution FROM decision_gates WHERE id = ?').get(gateId)?.resolution === 'yes, ship',
  { asksBefore: asksBefore.length, asksAfter: asksAfter.length, gateRow, again: again.stderr.trim().slice(0, 100) });

// the read verbs answer (and leave no journal line): one per noun
const readVerbs = [['bus', 'runs'], ['bus', 'switches'], ['bus', 'cap'], ['bus', 'snapshot'], ['log', 'path'], ['log', 'level']];
const readOk = [];
for (const v of readVerbs) { const r = await run([...v, '--json'], { read: true }); readOk.push({ v: v.join(' '), ok: r.code === 0 && json(r) !== undefined, err: r.stderr.slice(0, 80) }); }
clause('fleet_reads', readOk.every((r) => r.ok), { readOk: readOk.filter((r) => !r.ok) });

// ── self_approval (#897, c-self-approval): an agent answering a permission request of its OWN session is refused non-zero naming self-approval and journaled `refused`; another agent's call is not refused for THAT reason
{
  const self = await run(['agent', 'permission', A.id, 'req-self', 'allow'], { env: asA, method: 'agentSdkPermissionReply', outcome: 'refused' });
  const selfAns = await run(['agent', 'answer', A.id, 'req-self', '--json', '[]'], { env: asA, method: 'agentSdkAnswerableReply', outcome: 'refused' });
  const peer = await run(['agent', 'permission', B.id, 'req-peer', 'allow'], { env: asA, method: 'agentSdkPermissionReply', outcome: 'refused' });
  clause('self_approval',
    self.code !== 0 && /self-approval/.test(self.stderr) && /self-approval/.test(self.line?.reason ?? '') && self.line?.caller === A.id && self.line?.target === A.id &&
    selfAns.code !== 0 && /self-approval/.test(selfAns.stderr) && /self-approval/.test(selfAns.line?.reason ?? '') &&
    peer.code !== 0 && !/self-approval/.test(peer.stderr) && !/self-approval/.test(peer.line?.reason ?? '') && peer.line?.target === B.id,
    { self: self.stderr.slice(0, 160), peer: peer.stderr.slice(0, 160), selfAnsCode: selfAns.code });
}

// ── argv_secret / stdin_secret (#899, c-secret-stdin): a secret in argv is refused naming --stdin, never echoed, the host never reached (no journal line); via stdin it is stored, never printed, never journaled.
// The decoy on stdin means a build that ignored the argv refusal would STORE it and exit 0 instead of refusing.
{
  const SECRET = 'lin_api_SECRETVALUE0123456789';
  const jBefore = journal().length;
  const viaArgv = await cli(['settings', 'set', 'linear.key', SECRET], asA, `${SECRET}\n`);
  const jAfterArgv = journal().length;
  clause('argv_secret',
    viaArgv.code !== 0 && /--stdin/.test(viaArgv.stderr) && !(viaArgv.stdout + viaArgv.stderr).includes(SECRET) && jAfterArgv === jBefore,
    { code: viaArgv.code, stderr: viaArgv.stderr.slice(0, 160), journalMoved: jAfterArgv - jBefore });
  const STORED = 'lin_api_STDINVALUE9876543210';
  const before = journal().length;
  const viaStdin = await cli(['settings', 'set', 'linear.key', '--stdin'], asA, `${STORED}\n`);
  const lines2 = journal().slice(before);
  clause('stdin_secret',
    viaStdin.code === 0 && !(viaStdin.stdout + viaStdin.stderr).includes(STORED) && lines2.length === 1 && lines2[0].method === 'saveLinearKey' && lines2[0].outcome === 'ok' && !JSON.stringify(lines2).includes(STORED) &&
    !fs.readFileSync(journalFile, 'utf8').includes(STORED),
    { code: viaStdin.code, stderr: viaStdin.stderr.slice(0, 160), lines: lines2.length });
}

// ── old_name_refused (#905): an OLD verb name is an unknown command naming the new form, and reaches the host with NOTHING (no /call, no counter); the new spelling runs
{
  const before = journal().length;
  const old1 = await cli(['repos', 'list', '--json']); // old-name-ok: the refused name is the arm
  const old2 = await cli(['repos', '--help']); // old-name-ok
  const fresh = await cli(['repo', 'list', '--json']);
  clause('old_name_refused',
    old1.code !== 0 && /^unknown command: repos$/m.test(old1.stderr) && /renamed: use orchestra repo list/.test(old1.stderr) && old1.stdout === '' &&
    old2.code !== 0 && /renamed: use orchestra repo/.test(old2.stderr) &&
    fresh.code === 0 && !/renamed:/.test(fresh.stderr) && journal().length === before, // a read journals nothing; the refused old names reached no host route
    { before, after: journal().length, hint: old1.stderr.slice(0, 120), oldCode: old1.code, freshCode: fresh.code });
}

// ── zero tokens
clause('zero_tokens', apiHits === 0, { apiHits });

// under the daemon: it is the SAME process (pid + start ticks) and still answers on its socket — a rig that fell back to its own server would read red here
if (role === 'hostd') { const w = await witness(daemon); clause('daemon_host', w.ok, { why: w.why }); }
if (role === 'app') server.close();
api.close();
const ok = clauses.every((c) => c.ok);
console.log(JSON.stringify({ ok, role, tree: TREE === REPO ? 'repo' : TREE, clauses }));
for (const c of clauses) console.log(`CLAUSE ${c.clause} ${c.ok ? 'PASS' : 'FAIL'}`);
emitRoleLine({ rig: RIG, role, client, verdict: ok ? 'PASS' : 'FAIL', why: ok ? 'every clause ok' : `red: ${clauses.filter((c) => !c.ok).map((c) => c.clause).join(',')}` });
process.exit(ok ? 0 : 1);
