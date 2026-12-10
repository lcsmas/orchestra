// #762 — `orchestra accounts …` / `orchestra repos …` END TO END on a SCRATCH home: the BUILT CLI (dist-electron/cli.js) → a unix socket serving the REAL
// `/accountsAdmin` dispatcher (dispatchAccountsAdmin) → the REAL store + keystore. No app, no claude, no network; never the user's accounts.
// Run (after `pnpm run build:cli`): node --experimental-strip-types --import ./scripts/.r2-register.mjs scripts/e2e-accounts-admin.mjs [tree]  → one JSON, RC 0 = all arms ok
//   add / set / remove / env set / env unset / env show / env-file / login / check / repos list / repos set-account: each exit code + stdout + the store.json it left
//   secret_argv ★  a secret as an argument: exit 2, store.json byte-identical, the secret in no stream     env_literal ★  no store.json field ever holds a value, only `${VAR}`
//   envfile_mode ★ a 0644 env file: exit 3, nothing recorded; later chmod 644 of a recorded one → check exit 3 (fail closed)     leak_scan ★  the secret value is in no file of the scratch home
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkScratch } from './.scratch-guard.mjs';

const TREE = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
const BASE = process.env.E2E_HOME ?? path.join(process.env.TMPDIR ?? os.tmpdir(), 'e2e-accounts-admin');
const home = path.join(BASE, 'h-' + process.pid);
const g = checkScratch(home, BASE);
if (!g.ok) { console.log(JSON.stringify({ ok: false, error: `SAFETY: ${g.clause} ${g.detail}` })); process.exit(3); }
fs.rmSync(home, { recursive: true, force: true });
fs.mkdirSync(path.join(home, '.orchestra'), { recursive: true });
process.env.ORCHESTRA_HOME = path.join(home, '.orchestra');
process.env.HOME = home;
delete process.env.CLAUDE_CONFIG_DIR;
const CLI = path.join(TREE, 'dist-electron', 'cli.js');
if (!fs.existsSync(CLI)) { console.log(JSON.stringify({ ok: false, error: `${CLI} missing — pnpm run build:cli` })); process.exit(3); }

const SECRET = 'sk-ant-RIGSECRET-0123456789abcdef';
const URL_SECRET = 'https://gateway-rigsecret.example.invalid';
const broadcasts = [];
let hasUi = false;
const { initPlatform } = await import(`${TREE}/src/main/platform/index.ts`);
initPlatform({
  kind: 'headless-e2e-accounts-admin', broadcast: (ch, ...a) => { broadcasts.push([ch, ...a]); }, broadcastPtyData: () => true, canBroadcast: () => hasUi, isFocused: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => home, getLogsDir: () => `${home}/logs`, getAppVersion: () => '0.0.0-e2e-accounts-admin', getAppMetrics: () => [],
  isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});
const { store } = await import(`${TREE}/src/main/store.ts`);
await store.load?.();
const { dispatchAccountsAdmin } = await import(`${TREE}/src/main/accounts-admin.ts`);
const secrets = await import(`${TREE}/src/main/secrets.ts`);

// The socket: exactly the route the app's hooks server adds, nothing else.
const sock = path.join(home, 'orch.sock');
const server = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', async () => {
    const out = req.url === '/accountsAdmin' ? await dispatchAccountsAdmin(JSON.parse(data || '{}')) : {};
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(out));
  });
});
await new Promise((r) => server.listen(sock, r));

const cli = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, HOME: home, ORCHESTRA_SOCK: sock, POOL_KEY: '', NO_COLOR: '1' }, cwd: home, encoding: 'utf8' },
    (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
});
const storeFile = path.join(home, 'orchestra', 'store.json');
const storeText = () => (fs.existsSync(storeFile) ? fs.readFileSync(storeFile, 'utf8') : '');
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const json = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };
const arms = [];
const arm = (name, star, ok, detail = {}) => arms.push({ arm: name, star, ok: !!ok, ...detail });

// ---- accounts add / list / set
const addMc = await cli('accounts', 'add', '--label', 'mc', '--config-dir', path.join(home, 'cfg-mc'), '--output', 'json');
const mcId = json(addMc)?.account?.id;
arm('add', false, addMc.code === 0 && mcId && store.accounts.some((a) => a.id === mcId && a.label === 'mc'), { code: addMc.code });
const addPerso = await cli('accounts', 'add', '--label', 'perso', '--config-dir', path.join(home, 'cfg-perso'), '--inherit-from', 'mc', '--output', 'json');
arm('add_second', false, addPerso.code === 0 && store.accounts.length === 2, { code: addPerso.code });
const dup = await cli('accounts', 'add', '--label', 'MC', '--config-dir', path.join(home, 'cfg-other'), '--output', 'json');
arm('add_duplicate_label', true, dup.code === 5 && json(dup)?.reason === 'duplicate-label' && store.accounts.length === 2, { code: dup.code });
const list = await cli('accounts', 'list', '--output', 'json');
arm('list', false, list.code === 0 && json(list)?.accounts?.length === 2 && json(list).accounts.every((a) => Array.isArray(a.envNames)), { code: list.code });
const listHuman = await cli('accounts');
arm('list_human', false, listHuman.code === 0 && /mc/.test(listHuman.stdout) && /perso/.test(listHuman.stdout));
const set = await cli('accounts', 'set', 'perso', '--label', 'personal', '--scratch-default', '--output', 'json');
arm('set', false, set.code === 0 && store.accounts.find((a) => a.label === 'personal')?.scratchDefault === true, { code: set.code });
arm('scratch_default_single', true, store.accounts.filter((a) => a.scratchDefault).length === 1);
await cli('accounts', 'set', 'personal', '--label', 'perso');
arm('unknown_account', true, (await cli('accounts', 'set', 'ghost', '--label', 'x', '--output', 'json')).code === 4);

// ---- env set: the template only
const envSet = await cli('accounts', 'env', 'set', 'mc', 'ANTHROPIC_API_KEY', '--from-env', 'POOL_KEY', '--output', 'json');
await cli('accounts', 'env', 'set', 'mc', 'ANTHROPIC_BASE_URL', '--from-env', 'POOL_URL');
const mcEnv = store.accounts.find((a) => a.id === mcId)?.env;
arm('env_set', false, envSet.code === 0 && mcEnv?.ANTHROPIC_API_KEY === '${POOL_KEY}' && mcEnv?.ANTHROPIC_BASE_URL === '${POOL_URL}', { env: mcEnv });
arm('env_literal', true, Object.values(store.accounts.flatMap((a) => Object.values(a.env ?? {}))).every((v) => /^\$\{[A-Z_]+\}$/.test(v)) && !storeText().includes(SECRET));

// ---- secrets as arguments: refused, nothing changes
const before = sha(storeText());
const secretCases = [
  ['accounts', 'env', 'set', 'mc', 'ANTHROPIC_API_KEY', SECRET],
  ['accounts', 'env', 'set', 'mc', 'ANTHROPIC_API_KEY', `ANTHROPIC_API_KEY=${SECRET}`],
  ['accounts', 'env', 'set', 'mc', 'ANTHROPIC_API_KEY', '--value', SECRET],
  ['accounts', 'env', 'set', 'mc', 'ANTHROPIC_API_KEY', '--from-env', SECRET],
  ['accounts', 'add', '--label', 'x', '--config-dir', path.join(home, 'x'), '--api-key', SECRET],
  ['accounts', 'set', 'mc', `--label=${SECRET}`],
];
const secretRuns = [];
for (const c of secretCases) secretRuns.push(await cli(...c, '--output', 'json'));
arm('secret_argv', true, secretRuns.every((r) => r.code === 2 && json(r)?.reason === 'secret-in-argv') && sha(storeText()) === before && secretRuns.every((r) => !r.stdout.includes('RIGSECRET') && !r.stderr.includes('RIGSECRET')), { codes: secretRuns.map((r) => r.code) });
// the host route refuses a secret-shaped field too (a raw caller of the socket; the plan alone would accept this request)
const rawReq = await new Promise((resolve) => {
  const req = http.request({ socketPath: sock, method: 'POST', path: '/accountsAdmin', headers: { 'Content-Type': 'application/json' } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve(JSON.parse(d))); });
  req.end(JSON.stringify({ op: 'envSet', account: 'mc', name: 'ANTHROPIC_API_KEY', fromEnv: 'POOL_KEY', value: SECRET })); // a valid request + a stray value field: only the host scan refuses it
});
arm('secret_raw_route', true, rawReq.ok === false && rawReq.reason === 'secret-in-argv' && !JSON.stringify(rawReq).includes('RIGSECRET') && sha(storeText()) === before);

// ---- env file: 0644 refused, 0600 recorded
const envPath = path.join(home, 'mc.env');
fs.writeFileSync(envPath, `POOL_KEY=${SECRET}\nPOOL_URL=${URL_SECRET}\n`);
fs.chmodSync(envPath, 0o644);
const efBad = await cli('accounts', 'env-file', 'mc', envPath, '--output', 'json');
arm('envfile_mode', true, efBad.code === 3 && json(efBad)?.reason === 'env-file-mode' && !store.accounts.find((a) => a.id === mcId)?.envFile && !efBad.stdout.includes('RIGSECRET'), { code: efBad.code });
fs.chmodSync(envPath, 0o600);
const efOk = await cli('accounts', 'env-file', 'mc', envPath, '--output', 'json');
arm('env_file', false, efOk.code === 0 && store.accounts.find((a) => a.id === mcId)?.envFile === envPath && JSON.stringify(json(efOk)?.names) === JSON.stringify(['POOL_KEY', 'POOL_URL']) && !efOk.stdout.includes('RIGSECRET'), { code: efOk.code });
const efMissing = await cli('accounts', 'env-file', 'mc', path.join(home, 'nope.env'), '--output', 'json');
arm('envfile_missing', true, efMissing.code === 3 && json(efMissing)?.reason === 'env-file-missing');

// ---- env show / check
const show = await cli('accounts', 'env', 'show', 'mc', '--output', 'json');
arm('env_show', false, show.code === 0 && json(show)?.env?.length === 2 && json(show).env.every((e) => e.resolved) && !show.stdout.includes('RIGSECRET') && !show.stdout.includes('gateway-rigsecret'));
const showH = await cli('accounts', 'env', 'show', 'mc');
arm('env_show_human', false, showH.code === 0 && /ANTHROPIC_API_KEY/.test(showH.stdout) && !/RIGSECRET/.test(showH.stdout));
const chk = await cli('accounts', 'check', 'mc', '--output', 'json');
const chkJ = json(chk)?.check;
arm('check_ok', false, chk.code === 0 && chkJ?.credential === 'api-key' && chkJ?.baseUrl === 'custom' && !chk.stdout.includes('RIGSECRET') && !chk.stdout.includes('gateway-rigsecret'), { code: chk.code });
const chkH = await cli('accounts', 'check', 'mc');
arm('check_human', false, chkH.code === 0 && /credential: api-key/.test(chkH.stdout) && !/RIGSECRET/.test(chkH.stdout));
fs.writeFileSync(envPath, `POOL_URL=${URL_SECRET}\n`, { mode: 0o600 }); // the key variable is gone
const chkUnres = await cli('accounts', 'check', 'mc', '--output', 'json');
arm('check_unresolved', true, chkUnres.code === 6 && json(chkUnres)?.reason === 'unresolved-template' && /POOL_KEY/.test(json(chkUnres)?.error ?? ''), { code: chkUnres.code });
fs.writeFileSync(envPath, `POOL_KEY=${SECRET}\nPOOL_URL=${URL_SECRET}\n`, { mode: 0o600 });
fs.chmodSync(envPath, 0o644);
const chkMode = await cli('accounts', 'check', 'mc', '--output', 'json');
arm('check_fail_closed', true, chkMode.code === 3 && json(chkMode)?.reason === 'env-file-mode' && json(chkMode)?.check?.credential !== 'api-key', { code: chkMode.code });
fs.chmodSync(envPath, 0o600);
const chkNone = await cli('accounts', 'check', 'perso', '--output', 'json');
arm('check_no_credential', true, chkNone.code === 6 && json(chkNone)?.reason === 'no-credential', { code: chkNone.code });
fs.mkdirSync(path.join(home, 'cfg-perso'), { recursive: true });
fs.writeFileSync(path.join(home, 'cfg-perso', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'tok-not-printed', expiresAt: 9e15 } }));
const chkOauth = await cli('accounts', 'check', 'perso', '--output', 'json');
arm('check_oauth', false, chkOauth.code === 0 && json(chkOauth)?.check?.credential === 'oauth' && !chkOauth.stdout.includes('tok-not-printed'), { code: chkOauth.code });

// ---- env unset
const unset = await cli('accounts', 'env', 'unset', 'mc', 'ANTHROPIC_BASE_URL', '--output', 'json');
arm('env_unset', false, unset.code === 0 && !('ANTHROPIC_BASE_URL' in (store.accounts.find((a) => a.id === mcId)?.env ?? {})));

// ---- login
const noUi = await cli('accounts', 'login', 'perso', '--output', 'json');
arm('login_no_ui', true, noUi.code === 1 && json(noUi)?.reason === 'no-ui' && /open Orchestra/.test(String(json(noUi)?.message ?? json(noUi)?.error ?? noUi.stdout + noUi.stderr)) && !broadcasts.some((b) => b[0] === 'accounts:loginRequest'));
hasUi = true;
const login = await cli('accounts', 'login', 'perso', '--output', 'json');
arm('login', false, login.code === 0 && broadcasts.some((b) => b[0] === 'accounts:loginRequest' && b[1] === store.accounts.find((a) => a.label === 'perso').id));

// ---- repos
const repoDir = path.join(home, 'repo');
fs.mkdirSync(repoDir, { recursive: true });
await store.addRepo({ path: repoDir, name: 'repo', defaultBranch: 'main' });
const setA = await cli('repos', 'set-account', 'repo', 'mc', '--output', 'json');
arm('repos_set_account', false, setA.code === 0 && store.repos.find((r) => r.path === repoDir)?.accountId === mcId, { code: setA.code });
const rl = await cli('repos', 'list', '--output', 'json');
arm('repos_list', false, rl.code === 0 && json(rl)?.repos?.[0]?.accountLabel === 'mc');
const rlH = await cli('repos');
arm('repos_list_human', false, rlH.code === 0 && /repo\s+mc/.test(rlH.stdout));
arm('repos_unknown', true, (await cli('repos', 'set-account', 'ghost', 'mc', '--output', 'json')).code === 4 && (await cli('repos', 'set-account', 'repo', 'ghost', '--output', 'json')).code === 4);

// ---- remove: refused while used
const rmRepo = await cli('accounts', 'remove', 'mc', '--output', 'json');
arm('remove_in_use_repo', true, rmRepo.code === 5 && json(rmRepo)?.reason === 'in-use' && store.accounts.some((a) => a.id === mcId));
await cli('repos', 'set-account', 'repo', '--default');
arm('repos_default', false, !store.repos.find((r) => r.path === repoDir)?.accountId);
await store.upsertWorkspace({ id: 'ws-pinned', name: 'repo · b', repoPath: repoDir, worktreePath: path.join(home, 'wt'), branch: 'b', baseBranch: 'main', createdAt: 1, status: 'idle', agent: 'claude', accountId: mcId });
const rmWs = await cli('accounts', 'remove', 'mc', '--output', 'json');
arm('remove_in_use_workspace', true, rmWs.code === 5 && json(rmWs)?.reason === 'in-use' && store.accounts.some((a) => a.id === mcId));
await store.upsertWorkspace({ ...store.getWorkspace('ws-pinned'), accountId: undefined });
await secrets.setAccountApiKey(mcId, 'KEYSTORE-ENTRY');
const keyedBefore = (await secrets.accountApiKeyIds()).includes(mcId);
const rm = await cli('accounts', 'remove', 'mc', '--output', 'json');
arm('remove', false, rm.code === 0 && !store.accounts.some((a) => a.id === mcId), { code: rm.code });
arm('remove_prunes_keystore', true, keyedBefore && !(await secrets.accountApiKeyIds()).includes(mcId));

// ---- leak scan: the secret values are in NO file of the scratch home (store.json, secrets.json, logs…) except the env file that holds them
const hits = [];
const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isSymbolicLink() || p === sock) continue; if (n.isDirectory()) walk(p); else { const t = fs.readFileSync(p, 'latin1'); if ((t.includes('RIGSECRET') || t.includes('gateway-rigsecret')) && p !== envPath) hits.push(path.relative(home, p)); } } };
walk(home);
arm('leak_scan', true, hits.length === 0, { hits });

server.close();
const bad = arms.filter((a) => !a.ok).map((a) => a.arm);
const verdict = { tree: TREE, ok: bad.length === 0, bad, arms: arms.length, home: checkScratch(home, BASE).ok ? 'scratch' : 'NOT-SCRATCH', detail: process.env.E2E_VERBOSE ? arms : undefined };
console.log(JSON.stringify(verdict, null, 1));
fs.rmSync(home, { recursive: true, force: true });
process.exit(verdict.ok ? 0 : 1);
