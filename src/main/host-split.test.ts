// #455 criteria 1, 2 and 5 — the host/window split of src/main/index.ts, pinned on source (index.ts / host-services.ts import Electron and cannot load under `node --test`).
// Criterion 1: every `start*` / `init*` / `register*` / `install*` call of the PRE-SPLIT index.ts (frozen below, from master 84f1960e) sits in exactly one of {host, frontend,
//   both-guarded}, and a call added LATER that is in none of the three fails — so a new `start*` cannot silently stay in the window path.
// Criterion 2: the `whenReady` host steps run in the host path; `checkDependencies` and every `dialog.*` are frontend only.
// Criterion 5 (the app-role half): the second app instance still exits, `second-instance` still focuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.join(import.meta.dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** Source with line + block comments and string/template literals' comment markers neutralised (calls inside comments never count). */
const code = (rel: string): string => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
const INDEX = code('src/main/index.ts');
const HOST = code('src/main/host-services.ts');

type Where = 'host' | 'frontend' | 'both-guarded';
// Every start / init / register / install call of the pre-split index.ts → where it lives now. `both-guarded`: runs in the app role AND the windowless role, safe with no window.
const PRE_SPLIT: Record<string, Where> = {
  // host — `startHostServices()` / `hostPreBoot()` / `hostPostBoot()` of src/main/host-services.ts
  initBus: 'host', startRunsForParentlessWorkspaces: 'host', startRunsForOwnerWorkspaces: 'host', startFanoutLoopReaper: 'host',
  startHooksServer: 'host', startAccesMobileHost: 'host', startSlackBotHost: 'host', startMemoryGuard: 'host', startAdmission: 'host',
  startDockerHold: 'host', startEventsSpool: 'host', startUsagePolling: 'host', startAccountUsagePolling: 'host', startPromptQueueFlusher: 'host',
  startInboxWatcher: 'host', startHumanGatesWatcher: 'host', startPauseUiWatcher: 'host', startSessionWatchdog: 'host', startResourceMonitor: 'host',
  startDockerSweep: 'host', startSandboxAutoBackup: 'host', startBusWake: 'host', startBusLiveness: 'host', startTurnErrorRetry: 'host',
  startRelanceHost: 'host', startVagueEndormieHost: 'host', startMemoryNotices: 'host', startPauseTrap: 'host', startMemoryPause: 'host',
  startMemoryAlert: 'host', startMemoryBanner: 'host', startAppUpdate: 'host', startClaudeCodeUpdate: 'host', startHibernationSweeper: 'host',
  startLoopScan: 'host', installAgentCliShim: 'host', installAgentGuiLaunchShims: 'host', installKeeper: 'host', installCliShim: 'host',
  // frontend — needs a window, a renderer or `ipcMain` (the host channels among them move onto the attach transport in #457)
  initBrowserPanels: 'frontend', initBrowserProfiles: 'frontend', initVoice: 'frontend', initBrowserCliHost: 'frontend',
  registerBusPaneIpc: 'frontend', registerStaleRunSource: 'frontend', registerPauseUiIpc: 'frontend', registerMemoryBannerIpc: 'frontend',
  registerVagueMarksIpc: 'frontend', registerAppUpdateIpc: 'frontend', registerClaudeCodeUpdateIpc: 'frontend', registerWatchersIpc: 'frontend',
  registerBlocNavigationIpc: 'frontend', installBlocNavigationGate: 'frontend',
  // both-guarded — the platform seam (its window accessor reads null with no window: every window call is a no-op) and the logger
  initPlatform: 'both-guarded', initLogger: 'both-guarded',
};

const CALL = /\b((?:start|init|register|install)[A-Z][A-Za-z0-9]*)\s*\(/g;
const callsOf = (src: string): string[] => [...src.matchAll(CALL)].map((m) => m[1]).filter((n) => !/^(?:installed|installAs)/.test(n));
const declared = (src: string): Set<string> => new Set([...src.matchAll(/\b(?:async\s+)?function\s+((?:start|init|register|install)[A-Z][A-Za-z0-9]*)\s*\(/g)].map((m) => m[1]));

test('1. every start*/init*/register*/install* call of the pre-split index.ts is classified in exactly one of {host, frontend, both-guarded}', () => {
  const pre = callsOf(
    // the pre-split file, from git (master 84f1960e) when available; the frozen table is the contract either way
    fs.existsSync(path.join(ROOT, '.git')) ? tryGit('84f1960e', 'src/main/index.ts') : '',
  );
  if (pre.length) {
    for (const n of new Set(pre)) assert.ok(n in PRE_SPLIT || n === 'startHostServices', `pre-split call ${n}() is not classified`);
    for (const n of Object.keys(PRE_SPLIT)) assert.ok(pre.includes(n), `${n} is classified but was not in the pre-split file (table drift)`);
  }
  assert.equal(Object.keys(PRE_SPLIT).length, 55, 'the pre-split file had 55 distinct calls');
});

// #844: these three host calls moved behind ONE composer (src/main/host-sidecars.ts); the host list calls `startHostSidecars`
const COMPOSED = new Set(['startAccesMobileHost', 'startSlackBotHost', 'startClaudeCodeUpdate']);

test('1. each call lives where its class says: host → host-services.ts only, frontend → index.ts only, both-guarded → index.ts, once', () => {
  for (const [name, where] of Object.entries(PRE_SPLIT)) {
    if (COMPOSED.has(name)) {
      assert.ok(callsOf(HOST).includes('startHostSidecars'), `${name}() is started by the host list through startHostSidecars()`);
      assert.equal(callsOf(INDEX).filter((n) => n === name).length + callsOf(HOST).filter((n) => n === name).length, 0, `${name}() has no second start site`);
      continue;
    }
    const inIndex = callsOf(INDEX).filter((n) => n === name).length;
    const inHost = callsOf(HOST).filter((n) => n === name).length;
    // #846: the attached app's OWN update strip (this app's build vs the daemon's) starts in the client window path too, once
    const clientToo = name === 'startAppUpdate' ? 1 : 0;
    if (where === 'host') assert.deepEqual([inHost >= 1, inIndex], [true, clientToo], `${name}() belongs to the host list, not the window path`);
    else assert.deepEqual([inIndex >= 1, inHost], [true, 0], `${name}() is ${where}: index.ts only`);
    if (where !== 'host') assert.equal(inIndex, 1, `${name}() once`);
  }
});

test('1. a start*/init*/register*/install* call added later, in neither file\'s table, fails (no silent window-path start)', () => {
  const known = new Set([...Object.keys(PRE_SPLIT), 'startHostServices', 'startRepoSync', 'acquireClientLock', 'startHostdAttachServer', 'installForwarders', 'startHostSidecars']); // #457: the daemon's attach server + the client's forwarders
  const own = new Set([...declared(INDEX), ...declared(HOST)]);
  for (const [file, src] of [['index.ts', INDEX], ['host-services.ts', HOST]] as const) {
    for (const n of new Set(callsOf(src))) {
      if (own.has(n) && n !== 'startHostServices' && n !== 'startRepoSync') continue; // a local helper's own declaration/use
      assert.ok(known.has(n), `${file}: ${n}() is a new start/init/register/install call — classify it in PRE_SPLIT (host / frontend / both-guarded)`);
    }
  }
});

test('1. ONE startHostServices() is called by the app role (after its window) and by the windowless role; nothing else calls a host start', () => {
  assert.match(HOST, /export async function startHostServices\(\)/);
  const appRole = INDEX.slice(INDEX.indexOf('async function createMainWindow()'), INDEX.indexOf('async function bootWindowless()'));
  const windowless = code('src/main/hostd.ts').slice(code('src/main/hostd.ts').indexOf('export async function runHostd('));
  assert.match(INDEX.slice(INDEX.indexOf('async function bootWindowless()'), INDEX.indexOf('function getMainWindow()')), /await runHostd\(/, 'the windowless role is runHostd (#456)');
  assert.equal([...INDEX.matchAll(/\bstartHostServices\(\)/g)].length, 1, 'one call site in index.ts (the app role); the windowless role calls it from hostd.ts');
  assert.ok(appRole.includes('new BrowserWindow(') && appRole.indexOf('new BrowserWindow(') < appRole.indexOf('await startHostServices()'), 'the app role starts the host once its window exists');
  assert.ok(windowless.includes('await startHostServices()') && !/BrowserWindow|loadFile|loadURL/.test(windowless), 'the windowless role starts the host and touches no window');
  assert.match(INDEX, /await ?store\.load|await loadHostState\(\)/, 'host state loads first');
  // the host module never reaches for a window, a renderer channel or a native dialog
  assert.doesNotMatch(HOST, /\b(?:BrowserWindow|ipcMain|dialog\.|webContents\.send|mainWindow)\b/);
});

test('2. the whenReady host steps run in the host path (hostPreBoot / hostPostBoot), for BOTH roles; checkDependencies is the app role\'s alone', () => {
  const ready = INDEX.slice(INDEX.search(/app\.whenReady\(\)\.then/));
  assert.match(ready, /hostPreBoot\(\);/);
  assert.match(ready, /hostPostBoot\(keyringDecision\?\.store === 'gnome-libsecret'\);/);
  assert.match(ready, /if \(ROLE === 'app'\) void checkDependencies\(\)/, 'the native dialog is app-only');
  assert.ok(ready.indexOf('hostPreBoot();') < ready.indexOf('await createMainWindow()'), 'the shims + keeper runtime precede the window (an early session must find them)');
  assert.ok(ready.indexOf('await createMainWindow()') < ready.indexOf('hostPostBoot('), 'the keeper reconcile follows the store load');
  const pre = HOST.slice(HOST.indexOf('export function hostPreBoot()'), HOST.indexOf('export async function startHostServices'));
  for (const c of ['installAgentCliShim();', 'installAgentGuiLaunchShims();', 'installKeeper();']) assert.ok(pre.includes(c), `hostPreBoot runs ${c}`);
  const post = HOST.slice(HOST.indexOf('export function hostPostBoot('), HOST.indexOf('async function reconcileKeepersAtStartup'));
  for (const c of ['reencryptInBackground(', 'reconcileKeepersAtStartup();', 'startLoopScan();', 'installCliShim();']) assert.ok(post.includes(c), `hostPostBoot runs ${c}`);
  for (const gone of ['installAgentCliShim', 'installKeeper', 'reconcileKeepersAtStartup', 'startLoopScan', 'installCliShim']) {
    assert.ok(!new RegExp(`\\b${gone}\\(`).test(INDEX), `${gone}() left index.ts`);
  }
  assert.ok(!/\bcheckDependencies\b/.test(HOST));
});

test('2. `grep dialog\\.` in src/main (code, not comments) names only frontend files', () => {
  const FRONTEND = new Set(['index.ts']);
  const dir = path.join(ROOT, 'src', 'main');
  const hits: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && /\bdialog\.\w+/.test(code(path.relative(ROOT, p)))) hits.push(path.relative(dir, p));
    }
  };
  walk(dir);
  assert.deepEqual(hits.filter((f) => !FRONTEND.has(f)), [], 'a host file calls dialog.* — it would pop a native window in a daemon');
  assert.ok(hits.includes('index.ts'), 'control: the scan sees the frontend\'s dialog calls');
});

test('5. the app role is today\'s: a second app instance exits before ready, and `second-instance` still focuses the window', () => {
  const lifecycle = INDEX.slice(INDEX.indexOf('const lockDeps'));
  assert.match(lifecycle, /gotClient = acquireClientLock\(\);/, 'the client lock (#455)');
  assert.match(lifecycle, /if \(gotClient && !app\.requestSingleInstanceLock\(\)\)/, 'Electron\'s lock stays for the APP role (an older build knows no client lock)');
  assert.equal([...lifecycle.matchAll(/requestSingleInstanceLock/g)].length, 1, 'once — and never in the windowless branch');
  assert.match(lifecycle, /if \(!gotClient\) \{[\s\S]*?exitBeforeReady\('another Orchestra instance is already running — focusing it and exiting'\)/);
  assert.match(lifecycle, /app\.exit\(0\)/, 'app.exit, not app.quit: the lifecycle wiring below never runs');
  assert.match(lifecycle, /app\.on\('second-instance', focusMainWindow\)/);
  assert.match(lifecycle, /setClientFocusHandler\(focusMainWindow\)/);
  assert.match(lifecycle, /mainWindow\.restore\(\);[\s\S]*mainWindow\.show\(\);[\s\S]*mainWindow\.focus\(\);/);
});

function tryGit(rev: string, file: string): string {
  try {
    return code0(execFileSync('git', ['-C', ROOT, 'show', `${rev}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return ''; // shallow clone / no such commit: the frozen table stands alone
  }
}
function code0(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}
