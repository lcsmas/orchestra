// #843 — mutation proof of the host→client browser call: each mutant breaks ONE claim (the verified workspace is the only one the app is
// asked for, « open Orchestra » when nobody is attached, the timeout, the detach, the tab-memory « no panel ») and the unit test must go RED.
// Strings are verified live (exactly once); every file is restored byte-exact after each mutant. Usage: node scripts/browser-forward-mutants.mjs [--only 1,5] [--list]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = ['src/main/browser-forward.test.ts'];
const R = 'src/main/browser-request-route.ts';
const C = 'src/main/hostd-reverse-call.ts';
const S = 'src/main/browser-tab-source-remote.ts';
const H = 'src/main/browser-cdp-host.ts';
const P = 'src/main/browser-panel.ts';
const MUTANTS = [
  // --- claim 1: the app is asked for the caller's own workspace, after the host verified the key
  ['the host forwards without verifying the session key', R, "const verdict = deps.verify(id, key);", "const verdict: string = 'ok';"],
  ['a workspace id smuggled in the CLI message re-points the call', R, '    wsId: id,\n', "    wsId: typeof msg.wsId === 'string' ? msg.wsId : id,\n"],
  ['the tabs op is dropped on its way to the app', R, "...(msg.op === 'tabs' ? { op: 'tabs' as const } : {}),", ''],
  ['the daemon serves a panel itself instead of forwarding', H, 'panelsHere: panelsAreLocal,', 'panelsHere: () => true,'],
  ['the panel host test is always true (the daemon believes it has panels)', P, 'return getWindow !== null;', 'return true;'],
  ['the app never binds its browser handlers (the daemon\'s calls are answered « no handler »)', H, 'bindHostRequestHandlers(browserHostRequestHandlers); //', 'void 0; //'],
  // --- claim 2: no app attached
  ['the no-app message no longer names « open Orchestra »', C, 'export const OPEN_ORCHESTRA_MESSAGE = \'no Orchestra app is attached to the host — open Orchestra (the app window), then retry\';', 'export const OPEN_ORCHESTRA_MESSAGE = \'no Orchestra app is attached to the host\';'],
  ['no app attached: the call waits forever', C, "if (!link) return Promise.reject(new ClientCallError('no-client', OPEN_ORCHESTRA_MESSAGE));", 'if (!link) return new Promise(() => {});'],
  ['a second attach does not replace the first (the newest app is never asked)', C, '  current = link;\n  if (old)', '  current = old ?? link;\n  if (old)'],
  ['an attach edge listener runs before the transport writes its hello reply (the first line the app reads is a request)', C, '  setImmediate(() => {\n    if (current) fire(true);', '  ((f: () => void) => f())(() => {\n    if (current) fire(true);'],
  // --- claim 3: timeout + detach
  ['the timeout never fires', C, '}, opts.timeoutMs);', '}, 2_147_483_647);'],
  ['a detach leaves the call in flight', C, "failAll(link, 'the Orchestra app detached before it answered — open Orchestra and retry');", 'void 0;'],
  ['a handler error is answered as a success', C, "(e: unknown) => write({ rp: f.rq, error: e instanceof Error ? e.message : String(e) }),", "(e: unknown) => write({ rp: f.rq, result: { ok: true, binary: '/x', wsUrl: 'ws://x', env: {} } }),"],
  ['the host does not stamp a deadline on the forwarded call', R, '{ ...call, expiresAt: Date.now() + timeoutMs }', 'call'],
  ['the app serves a call whose deadline has passed', R, 'if (expiresAt !== undefined && Date.now() > expiresAt) return', 'if (false) return'],
  // --- claim 4: tab memory
  ['a replaced app\'s copy stays installed under its successor', S, '    uninstall(); // a replaced', '    if (!isAttached) uninstall(); // a replaced'],
  ['the follower withdraws a source that is not its own', S, 'if (current() === source) set(null);', 'set(null);'],
  ['a detached app leaves its tab source (and its last copy) installed', S, '    snap = null;\n    if (installed) {\n      installed = false;\n      if (current() === source) set(null);\n    }\n', ''],
  ['a detached app reads as an empty panel (0 MB), not « no panel »', S, '      installed = false;\n      if (current() === source) set(null);', '      installed = false;\n      if (current() === source) set({ tabs: () => [], nonTabPids: () => [] });'],
  ['a copy the app stopped refreshing is trusted forever', S, 'if (!snap || now() - snap.at > maxAgeMs)', 'if (!snap)'],
  ['the follower overrides the panels the process owns (app-host)', S, 'if (!enabled() || !attached()) return false;', 'if (!attached()) return false;'],
  ['the app answers the tab source with a source it does not have as an empty one', S, "if (!src) throw new Error('this app has no browser panel to read');", 'if (!src) return { tabs: [], nonTabPids: [] };'],
];

if (process.argv.includes('--list')) { for (const [n, f] of MUTANTS) console.log(`${f}\t${n}`); process.exit(0); }
const only = process.argv.includes('--only') ? new Set(process.argv[process.argv.indexOf('--only') + 1].split(',').map(Number)) : null;
const files = new Map();
const restoreAll = () => { for (const [f, b] of files) fs.writeFileSync(f, b); };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restoreAll(); process.exit(130); });
const unit = () => spawnSync(process.execPath, ['--test', '--experimental-strip-types', ...TESTS], { cwd: root, encoding: 'utf8', timeout: 120_000 });
let survived = 0;
try {
  for (const [, f] of MUTANTS) { const p = path.join(root, f); if (!files.has(p)) files.set(p, fs.readFileSync(p)); }
  const base = unit();
  if (base.status !== 0) throw new Error('ABORT: the unmutated unit tests are not green');
  console.log(`baseline green (${/# pass (\d+)/.exec(base.stdout)?.[1]} pass)`);
  for (const [i, [name, f, find, repl]] of MUTANTS.entries()) {
    if (only && !only.has(i + 1)) continue;
    const p = path.join(root, f); const src = files.get(p).toString('utf8');
    const n = src.split(find).length - 1;
    if (n !== 1) throw new Error(`ABORT: mutant ${i + 1} "${name}": target occurs ${n}× in ${f} (want 1)`);
    fs.writeFileSync(p, src.replace(find, () => repl));
    const r = unit();
    fs.writeFileSync(p, files.get(p));
    const killed = r.status !== 0;
    if (!killed) survived++;
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${String(i + 1).padStart(2)}  ${name}`);
  }
} catch (e) {
  restoreAll();
  console.error(String(e instanceof Error ? e.message : e));
  process.exit(2);
}
restoreAll();
console.log(survived ? `${survived} mutant(s) SURVIVED` : 'all mutants killed');
process.exit(survived ? 1 : 0);
