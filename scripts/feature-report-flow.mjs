// #1045 (spec #1044) — composed rig of the feature report: the BUILT CLI (dist-electron/cli.js) → a unix socket serving the REAL `/call` route (real apiHandlers / store)
// → the REAL feature store, read back by `orchestra feature report --json`; the Boucle arm is the REAL no-agent runner; the hook arm runs the scripts `installOrchestraHooks` writes.
// No window, no claude. Run (after `pnpm run build:cli`): node --experimental-strip-types --no-warnings --import ./scripts/.r2-register.mjs scripts/feature-report-flow.mjs
// → one JSON {clauses:[{clause, ok, …}]}, RC 0 = every clause ok. src/cli/feature-report-rig.test.ts asserts one clause group per acceptance criterion.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkScratch } from './.scratch-guard.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.E2E_HOME ?? path.join(process.env.TMPDIR ?? os.tmpdir(), 'feature-report-flow');
const root = path.join(BASE, 'r-' + process.pid);
const g = checkScratch(root, BASE);
if (!g.ok) { console.log(JSON.stringify({ ok: false, error: `SAFETY: ${g.clause} ${g.detail}` })); process.exit(3); }
fs.rmSync(root, { recursive: true, force: true });
const home = path.join(root, '.orchestra');
fs.mkdirSync(home, { recursive: true });
const CLI = path.join(REPO, 'dist-electron', 'cli.js');
if (!fs.existsSync(CLI)) { console.log(JSON.stringify({ ok: false, error: `${CLI} missing — pnpm run build:cli` })); process.exit(3); }
for (const k of Object.keys(process.env)) if (/^(ORCHESTRA_|CLAUDE_CONFIG_DIR|CLAUDECODE|CLAUDE_CODE_|ANTHROPIC_)/.test(k)) delete process.env[k];
process.env.ORCHESTRA_AGENT_TMP_BASE = 'off';
process.env.ORCHESTRA_HOME = home;
process.env.HOME = root;

const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
initPlatform({
  kind: 'headless-feature-report-flow', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => root, getLogsDir: () => `${root}/logs`, getAppVersion: () => '0.0.0-feature-report-flow', getAppMetrics: () => [],
  isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});
const { store } = await import(`${REPO}/src/main/store.ts`);
await store.load?.();
const { dispatchCallRequest } = await import(`${REPO}/src/main/call-route-host.ts`);
const { registerSessionKey, forgetSessionKey } = await import(`${REPO}/src/main/session-identity-host.ts`);
const { createNoAgentRunner } = await import(`${REPO}/src/main/noagent-runner.ts`);
const { dispatchAddRepoRequest } = await import(`${REPO}/src/main/workspaces.ts`);
const { startWatchStream, closeAllWatchStreams } = await import(`${REPO}/src/main/watch-host.ts`);
const { watchHostDeps } = await import(`${REPO}/src/main/watch-wiring.ts`);
const { installOrchestraHooks } = await import(`${REPO}/src/main/workspaces.ts`);

const sock = path.join(root, 'orch.sock');
let callRequests = 0;
let watchRequests = 0;
const server = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', async () => {
    let out = {};
    if (req.url === '/watch') { watchRequests++; return startWatchStream(req, res, JSON.parse(data || '{}'), watchHostDeps); }
    try {
      if (req.url === '/call') { callRequests++; out = await dispatchCallRequest(JSON.parse(data || '{}')); }
      else if (req.url === '/addRepo') out = await dispatchAddRepoRequest(JSON.parse(data || '{}'));
    } catch (e) { out = { ok: false, error: String(e?.message ?? e), failed: true }; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(out));
  });
});
await new Promise((r) => server.listen(sock, r));

const baseEnv = (h = home) => ({ PATH: process.env.PATH, HOME: root, ORCHESTRA_HOME: h, ORCHESTRA_SOCK: sock, ORCHESTRA_NO_AUTOSTART: '1', NO_COLOR: '1' });
const exec = (cmd, args, env, stdin = '', cwd = root) => new Promise((resolve) => {
  const child = execFile(cmd, args, { env, cwd, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
  child.stdin.end(stdin);
});
const cli = (args, env = {}, { home: h = home, cli: bin = CLI, node = [] } = {}) => exec(process.execPath, [...node, bin, ...args], { ...baseEnv(h), ...env });
const report = async (h = home, extra = []) => {
  const r = await cli(['feature', 'report', '--json', ...extra], {}, { home: h });
  if (r.code !== 0) throw new Error(`feature report failed: ${r.stderr}`);
  return JSON.parse(r.stdout);
};
/** Every counted emploi of the report: {part → {ok, refused, failed, human, agent, host}} over 90 days. */
const tallies = (rep) => Object.fromEntries(rep.features.flatMap((f) => f.parts.map((p) => {
  const w = p.windows['90'];
  const n = (s) => w.bySource[s].ok + w.bySource[s].refused + w.bySource[s].failed;
  return [p.part, { feature: f.id, ok: w.ok, refused: w.refused, failed: w.failed, human: n('human'), agent: n('agent'), host: n('host') }];
})).filter(([, t]) => t.ok + t.refused + t.failed > 0));
const total = (t) => Object.values(t).reduce((n, x) => n + x.ok + x.refused + x.failed, 0);
const delta = (before, after) => Object.fromEntries(Object.entries(after).map(([part, t]) => {
  const b = before[part] ?? {};
  return [part, Object.fromEntries(Object.entries(t).map(([k, v]) => [k, typeof v === 'number' ? v - (b[k] ?? 0) : v]))];
}).filter(([, t]) => t.ok + t.refused + t.failed > 0));
async function counted(run, h = home) {
  const before = tallies(await report(h));
  const r = await run();
  return { r, d: delta(before, tallies(await report(h))) };
}

const clauses = [];
const clause = (name, ok, detail = {}) => clauses.push({ clause: name, ok: !!ok, ...detail });
const step = async (name, fn) => {
  try { await fn(); } catch (e) { clause(name, false, { error: String(e?.stack ?? e).slice(0, 800) }); }
};

// ── 1: one command, one emploi — one that goes through /call, one that never reaches the host
await step('one_call', async () => {
  const before = callRequests;
  const { r, d } = await counted(() => cli(['workspace', 'create-scratch', '--json']));
  clause('one_call', r.code === 0 && callRequests === before + 1 && total(d) === 1 && d['workspace create-scratch']?.ok === 1 && d['workspace create-scratch'].feature === 'scratch-workspace', { r: r.code, d });
});
await step('one_settings', async () => {
  const before = callRequests;
  const { r, d } = await counted(() => cli(['settings', 'set', 'bloc-html', 'off']));
  clause('one_settings', r.code === 0 && callRequests > before && total(d) === 1 && d['settings set-bloc-html']?.ok === 1 && d['settings set-bloc-html'].feature === 'bloc-html', { r, d });
});
await step('one_offline', async () => {
  const before = callRequests;
  const { r, d } = await counted(() => cli(['bus', 'check']));
  clause('one_offline', callRequests === before && total(d) === 1 && d['bus check']?.feature === 'bus', { r: r.code, d });
});

// ── 2: sources
const ws = () => store.workspaces.find((w) => w.kind === 'scratch' && !w.archived);
await step('source_human', async () => {
  const { d } = await counted(() => cli(['workspace', 'create-scratch', '--json']));
  clause('source_human', total(d) === 1 && d['workspace create-scratch']?.human === 1, { d });
});
await step('source_agent', async () => {
  const key = 'k'.repeat(48);
  registerSessionKey(ws().id, key);
  const { r, d } = await counted(() => cli(['workspace', 'create-scratch', '--json'], { ORCHESTRA_WS_ID: ws().id, ORCHESTRA_SESSION_KEY: key }));
  clause('source_agent', r.code === 0 && total(d) === 1 && d['workspace create-scratch']?.agent === 1, { r, d });
});
await step('source_host', async () => {
  // The product's runner starts the no-agent command; the command runs one verb itself and one through a nested shell (as the Boucle runs its verbs).
  const id = 'boucle-rig-0001';
  const q = (s) => `'${s}'`;
  const cmd = `${q(process.execPath)} ${q(CLI)} workspace create-scratch --json; /bin/sh -c "${q(process.execPath)} ${q(CLI)} bus check"; touch ${q(path.join(root, 'boucle.done'))}`;
  const record = { id, noAgent: true, runCommand: cmd, worktreePath: root, branch: 'boucle-rig', repoPath: root };
  const runner = createNoAgentRunner({
    home, getWorkspace: (x) => (x === id ? record : store.getWorkspace(x)), runIdOf: () => id, scriptEnv: () => ({ ORCHESTRA_HOME: home, ORCHESTRA_NO_AUTOSTART: '1' }),
    hostEnv: baseEnv(), sock: () => sock, registerKey: registerSessionKey, forgetKey: forgetSessionKey, log: { info: () => {}, warn: () => {} },
  });
  store.workspaces.push(record);
  const { r, d } = await counted(async () => {
    const started = await runner.start(id);
    for (let i = 0; i < 400 && !fs.existsSync(path.join(root, 'boucle.done')); i++) await new Promise((res) => setTimeout(res, 50));
    return started;
  });
  store.workspaces.splice(store.workspaces.indexOf(record), 1);
  clause('source_host', r.ok && total(d) === 2 && d['workspace create-scratch']?.host === 1 && d['bus check']?.host === 1, { r, d, log: fs.readFileSync(runner.logFile(id), 'utf8').slice(-600) });
});

// ── 3: a command issued by a generated hook script
await step('hook', async () => {
  const tree = path.join(root, 'hook-worktree');
  fs.mkdirSync(tree, { recursive: true });
  await installOrchestraHooks(tree);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const seen = path.join(root, 'hook-env.json');
  // `orchestra` on the hook's PATH: the built CLI, after noting what env the script gave it.
  fs.writeFileSync(path.join(bin, 'orchestra'), `#!/bin/sh\nprintf '%s|%s\\n' "\${ORCHESTRA_FROM_HOOK:-}" "$*" >> '${seen}'\nexec '${process.execPath}' '${CLI}' "$@"\n`, { mode: 0o755 });
  const env = { ...baseEnv(), PATH: `${bin}:${process.env.PATH}`, ORCHESTRA_WS_ID: ws().id, ORCHESTRA_WORKTREE: tree };
  const scripts = ['fieldguide-instruction.sh'];
  // the loop member's guard: installed only for a loop member, so take the constant the installer writes
  const { SUBAGENT_MODEL_GUARD_SCRIPT } = await import(`${REPO}/src/shared/subagent-model-guard.ts`);
  fs.writeFileSync(path.join(tree, '.orchestra', 'subagent-model-guard.sh'), SUBAGENT_MODEL_GUARD_SCRIPT, { mode: 0o755 });
  fs.writeFileSync(path.join(tree, '.orchestra', 'subagent-model'), 'claude-rig-model\n');
  const { d } = await counted(async () => {
    for (const s of scripts) await exec('bash', [path.join(tree, '.orchestra', s)], env, '{}', tree);
    await exec('bash', [path.join(tree, '.orchestra', 'subagent-model-guard.sh')], env, JSON.stringify({ tool_name: 'Agent', tool_input: { model: 'opus', prompt: 'x' } }), tree);
  });
  const calls = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean) : [];
  // the env a hook script hands to `orchestra` makes even a counted verb not an emploi
  const marker = calls.length ? calls[0].split('|')[0] : '';
  const replay = await counted(() => cli(['workspace', 'create-scratch', '--json'], { ORCHESTRA_FROM_HOOK: marker }));
  clause('hook', calls.length === 2 && calls.every((c) => c.startsWith('1|')) && total(d) === 0 && replay.r.code === 0 && total(replay.d) === 0, { calls, d, replay: replay.d });
});

// ── 4: refused and failed
await step('refused', async () => {
  const { r, d } = await counted(() => cli(['workspace', 'archive', 'no-such-workspace-xyz']));
  clause('refused', r.code !== 0 && total(d) === 1 && d['workspace archive']?.refused === 1, { r, d });
});
await step('refused_parse', async () => {
  const { r, d } = await counted(() => cli(['workspace', 'archive']));
  clause('refused_parse', r.code === 2 && total(d) === 1 && d['workspace archive']?.refused === 1, { r, d });
});
await step('refused_thrown', async () => {
  // the handler itself says no (a plain throw), after the route accepted the call
  const before = callRequests;
  const { r, d } = await counted(() => cli(['agent', 'permission-mode', ws().id, 'nonsense']));
  clause('refused_thrown', r.code !== 0 && callRequests === before + 1 && total(d) === 1 && d['agent permission-mode']?.refused === 1, { r, d });
});
await step('failed_handler', async () => {
  const scratch = path.join(home, 'scratch');
  fs.renameSync(scratch, `${scratch}.kept`);
  fs.writeFileSync(scratch, 'a file where the scratch directory goes');
  try {
    const { r, d } = await counted(() => cli(['workspace', 'create-scratch', '--json']));
    clause('failed_handler', r.code !== 0 && total(d) === 1 && d['workspace create-scratch']?.failed === 1, { r, d });
  } finally {
    fs.rmSync(scratch);
    fs.renameSync(`${scratch}.kept`, scratch);
  }
});
// a socket route that catches every throw: a path that is no repo is refused, a system error while adding one is a failure
await step('broken_route', async () => {
  const repo = path.join(root, 'a-repo');
  fs.mkdirSync(repo, { recursive: true });
  await exec('git', ['init', '-q', repo], baseEnv());
  const plain = await counted(() => cli(['repo', 'add', root]));
  const real = store.addRepo;
  store.addRepo = () => Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
  let broken;
  try { broken = await counted(() => cli(['repo', 'add', repo])); } finally { store.addRepo = real; }
  clause('broken_route', plain.r.code !== 0 && total(plain.d) === 1 && plain.d['repo add']?.refused === 1 && broken.r.code !== 0 && total(broken.d) === 1 && broken.d['repo add']?.failed === 1, { plain: [plain.r, plain.d], broken: [broken.r, broken.d] });
});
// `watch` / `agent wait` talk to their own streaming route: a usage error and the host's « no » are refusals
await step('refused_wait', async () => {
  const cases = [
    [['agent', 'wait', ws().id, '--for', 'nonsense'], 'agent wait'],
    [['agent', 'wait'], 'agent wait'],
    [['watch', 'inbox-update', '--bogus'], 'watch inbox-update'],
    [['agent', 'wait', 'no-such-workspace-xyz', '--for', 'idle'], 'agent wait'],
  ];
  const got = [];
  for (const [argv, part] of cases) {
    const { r, d } = await counted(() => cli(argv));
    got.push({ argv, code: r.code, ok: r.code !== 0 && total(d) === 1 && d[part]?.refused === 1, d });
  }
  clause('refused_wait', got.every((g) => g.ok), { got });
});
// every spelling of `watch` is one emploi; only pushes that belong to no feature are plumbing
await step('watch_spellings', async () => {
  const run = (argv) => new Promise((resolve) => {
    const seen = watchRequests;
    const child = execFile(process.execPath, [CLI, ...argv], { env: baseEnv(), cwd: root }, (err) => resolve({ code: err ? err.code ?? 1 : 0 }));
    const poll = setInterval(() => { if (watchRequests > seen) { clearInterval(poll); setTimeout(() => child.kill('SIGINT'), 500); } }, 25);
    child.on('exit', () => clearInterval(poll));
  });
  const cases = [['watch', 'inbox-update'], ['watch', '--ws', ws().id, 'inbox-update'], ['watch', 'onInboxUpdate'], ['watch', 'agent-event', 'inbox-update']];
  const got = [];
  for (const argv of cases) {
    const { r, d } = await counted(() => run(argv));
    got.push({ argv, code: r.code, ok: r.code === 0 && total(d) === 1 && d['watch inbox-update']?.ok === 1, d });
  }
  const all = await counted(() => run(['watch', 'all'])); // every push at once: plumbing (spec: « pushes »)
  closeAllWatchStreams();
  clause('watch_spellings', got.every((g) => g.ok) && total(all.d) === 0, { got, all: all.d });
});
await step('failed_hostdown', async () => {
  const { r, d } = await counted(() => cli(['gate', 'list'], { ORCHESTRA_SOCK: path.join(root, 'nobody.sock') }));
  clause('failed_hostdown', r.code !== 0 && total(d) === 1 && d['gate list']?.failed === 1, { r, d });
});

// ── 5: never used features, countedSince
await step('never_used', async () => {
  const rep = await report();
  const today = new Date().toISOString().slice(0, 10);
  const fork = rep.features.find((f) => f.id === 'fork');
  const zero = ['7', '30', '90'].every((w) => fork.windows[w].ok + fork.windows[w].refused + fork.windows[w].failed === 0);
  const text = (await cli(['feature', 'report'])).stdout;
  const veille = rep.features.find((f) => f.id === 'veille'); // nothing counts it yet: never claimed as counted
  clause('never_used', rep.features.length === 56 && zero && fork.lastUse === null && fork.countedSince === today && veille.countedSince === null
    && /Veille \[veille\] — 0 ok, 0 refused, 0 failed \(7\/30\/90d\), never used, not counted yet/.test(text)
    && new RegExp(`Fork \\[fork\\] — 0 ok, 0 refused, 0 failed \\(7/30/90d\\), never used, counted since ${today}`).test(text), { n: rep.features.length, countedSince: fork.countedSince });
});

// ── 7: nothing a caller typed reaches the store
const SECRET = { arg: 'SENTINELARGq81', path: '/SENTINELPATHq81/x', branch: 'sentinel-branch-q81', error: 'SENTINELERRq81', ws: 'deadbeef-5e11-4e11-a000-0000000000q8' };
const leaks = (h, needles) => {
  const files = fs.readdirSync(h).filter((n) => n.startsWith('feature-'));
  const bytes = Buffer.concat(files.map((n) => fs.readFileSync(path.join(h, n))));
  return { files, found: needles.filter((n) => bytes.includes(Buffer.from(n))) };
};
const sensitive = async (h, bin) => {
  const runs = [
    [['workspace', 'rename', SECRET.branch, SECRET.arg], {}],
    [['workspace', 'status', SECRET.arg, SECRET.path], { ORCHESTRA_WS_ID: SECRET.ws }],
    [['workspace', 'archive', SECRET.error], { ORCHESTRA_WS_ID: SECRET.ws, ORCHESTRA_SESSION_KEY: SECRET.arg }],
    [['repo', 'add', SECRET.path], {}],
    [['bus', 'send', '--type', 'status', '--to', SECRET.ws, SECRET.arg], { ORCHESTRA_WS_ID: SECRET.ws, ORCHESTRA_RUN_ID: SECRET.ws }],
    [['browser', 'open', SECRET.path], { ORCHESTRA_WS_ID: SECRET.ws }],
    [['fanout', SECRET.arg], {}],
    [[SECRET.arg, SECRET.path], {}],
  ];
  for (const [args, env] of runs) await cli(args, env, { home: h, cli: bin });
  return runs.length;
};
const needles = [SECRET.arg, SECRET.path, 'SENTINELPATHq81', SECRET.branch, SECRET.error, SECRET.ws];
await step('privacy', async () => {
  const h = path.join(root, 'privacy-home');
  await sensitive(h, CLI);
  await sensitive(home, CLI);
  const counts = total(tallies(await report(h)));
  const real = [...store.workspaces.map((w) => w.id), ...store.workspaces.map((w) => w.branch).filter(Boolean)];
  const a = leaks(h, [...needles, root]);
  const b = leaks(home, [...needles, ...real, root]);
  clause('privacy', counts >= 5 && a.files.includes('feature-usage.sqlite') && a.found.length === 0 && b.found.length === 0, { counts, a, b });
});
await step('privacy_mutant', async () => {
  // A CLI that stores what was typed (the part bound in the insert becomes the argv): the same leak probe must find it.
  const src = fs.readFileSync(CLI, 'utf8');
  const needle = /x\.part,(\s*x\.source,\s*rebuilt)/g;
  const anchors = src.match(needle)?.length ?? 0;
  const mutant = path.join(path.dirname(CLI), `cli.feature-mutant-${process.pid}.js`);
  fs.writeFileSync(mutant, src.replace(needle, 'process.argv.slice(2).join(" "),$1'), { mode: 0o755 });
  try {
    const h = path.join(root, 'mutant-home');
    await sensitive(h, mutant);
    const a = leaks(h, needles);
    clause('privacy_mutant', anchors === 1 && a.found.length > 0, { a, anchors });
  } finally {
    fs.rmSync(mutant, { force: true });
  }
});

// ── 8: a store that cannot be written
const unwritable = async (name, breakIt, readable) => {
  await step(name, async () => {
    const h = path.join(root, `${name}-home`);
    const ok = path.join(root, `${name}-ok-home`);
    fs.mkdirSync(h, { recursive: true });
    await cli(['workspace', 'create-scratch', '--json'], {}, { home: h });
    breakIt(path.join(h, 'feature-usage.sqlite'), h);
    const args = ['workspace', 'archive', 'no-such-workspace-xyz'];
    const good = await cli(args, {}, { home: ok });
    const broken = await cli(args, {}, { home: h });
    const rep = await report(h);
    const today = new Date().toISOString().slice(0, 10);
    const same = good.code === broken.code && good.stdout === broken.stdout && good.stderr === broken.stderr && good.code !== 0;
    const kept = readable ? total(tallies(rep)) === 1 && !rep.unreadable : rep.unreadable === true;
    clause(name, same && rep.gaps.includes(today) && kept, { good, broken, gaps: rep.gaps, unreadable: rep.unreadable, kept: total(tallies(rep)) });
  });
};
await unwritable('unwritable_dir', (file) => { for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true }); fs.mkdirSync(file); }, false);
// A read-only file: root ignores the mode, so there the arm says so instead of passing on nothing.
if (process.getuid?.() !== 0) await unwritable('unwritable_readonly', (file) => fs.chmodSync(file, 0o400), true);
else clause('unwritable_readonly', true, { skipped: 'running as root' });

// ── 9: rows older than a year are dropped — the command really runs 400 days ago (a clock shifted by a preload), then today's run prunes it
await step('retention', async () => {
  const h = path.join(root, 'retention-home');
  const clock = path.join(root, 'clock.cjs');
  fs.writeFileSync(clock, `const off = Number(process.env.RIG_OFFSET_DAYS) * 86400000; const D = Date;\nglobalThis.Date = class extends D { constructor(...a) { a.length ? super(...a) : super(D.now() + off); } static now() { return D.now() + off; } };\n`);
  const at = (days, args) => cli(args, { RIG_OFFSET_DAYS: String(days) }, { home: h, node: ['--require', clock] });
  const { loadDatabaseCtor } = await import(`${REPO}/src/main/bus-binding.ts`); // the suite's ABI: CI's node_modules build is Electron's
  const Database = loadDatabaseCtor();
  const days = () => {
    const db = new Database(path.join(h, 'feature-usage.sqlite'), { readonly: true });
    const out = ['daily', 'durations'].flatMap((t) => db.prepare(`SELECT DISTINCT day FROM ${t}`).all().map((r) => `${t}:${r.day}`));
    db.close();
    return out.sort();
  };
  const iso = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  await at(-400, ['bus', 'check']);
  const oldDays = days();
  await at(-300, ['bus', 'check']);
  await at(0, ['bus', 'check']);
  const after = days();
  clause('retention', oldDays.join() === [`daily:${iso(-400)}`, `durations:${iso(-400)}`].join()
    && after.join() === [`daily:${iso(-300)}`, `daily:${iso(0)}`, `durations:${iso(-300)}`, `durations:${iso(0)}`].sort().join(), { oldDays, after });
});

server.close();
const ok = clauses.every((c) => c.ok);
console.log(JSON.stringify({ ok, clauses }));
if (ok) fs.rmSync(root, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
