// #842 — mutation proof of the daemon focus / notification rules (the "each claim has its must-FAIL arm" criterion): each mutant breaks ONE rule and src/main/hostd-focus.test.ts
// (one test per acceptance criterion) must go RED. Targets are verified live (exactly once); every file is restored byte-exact after each. Usage: node scripts/hostd-focus-mutants.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = ['src/main/hostd-focus.test.ts'];
const HF = 'src/main/hostd-focus.ts';
const ACT = 'src/main/activity.ts';
const API = 'src/main/api-handlers.ts';
const IDX = 'src/main/index.ts';
const HOST = 'src/main/hostd-host.ts';
// ["[claim] name", [[file, find, replace], ...]]  (the shape scripts/ci/mutant-anchors.mjs reads)
const MUTANTS = [
  ['[c1] toast gates on focus, not seen', [[ACT, 'if (seen || ws.loopingSince || child) return;', 'if (focused || ws.loopingSince || child) return;']]],
  ['[c1] question gates on focus, not seen', [[ACT, '    if (seen) return;\n    platform.notify({', '    if (focused) return;\n    platform.notify({']]],
  ['[c1] the open workspace is never recorded', [[API, '    setHostdActiveWorkspace(id); //', '    //']]],
  ['[c1] focus is never reported to the daemon as focused', [[HF, 'isFocused: () => attached && focused,', 'isFocused: () => false,']]],
  ['[c2] the daemon platform never enqueues', [[HF, 'notify: (n: UiNotification): void => singleton.enqueueNotification(n),', 'notify: (): void => {},']]],
  ['[c2] a notification with no client is pushed to nobody, not queued', [[HF, '      if (attached && ready) return send(p);', '      if (true) return send(p);']]],
  ['[c2] the queue is unbounded', [[HF, 'while (queue.length > NOTIFY_QUEUE_BOUND) {', 'while (false) {']]],
  ['[c2] the bound drops the newest, not the oldest', [[HF, '        queue.shift();', '        queue.pop();']]],
  ['[c2] the replay never happens', [[HF, '      for (const p of replay) send(p);', '      void replay;']]],
  ['[c2] the queue survives its replay (shown again on every attach)', [[HF, '      queue = [];\n      for', '      for']]],
  ['[c2] a notification is pushed before the client\'s listeners are bound (lost on the first attach)', [[HF, 'if (attached && ready) return send(p);', 'if (attached) return send(p);']]],
  ['[c2] the app never says its listeners are bound (nothing is ever replayed)', [[HF, "    void client.call('notificationsReady', []).catch(() => {});", '    void 0;']]],
  ['[c1] the daemon does not serve the focus methods', [[HOST, '...focusHostMethods()', '']]],
  ['[c1] the attach does not open the focus state', [[HF, '      queueMicrotask(() => attachFocusClient());', '      void 0;']]],
  ['[c1] the daemon platform keeps a constant isFocused / its own notify', [[IDX, 'createElectronPlatform(() => null), ...hostdFocusPlatform }', 'createElectronPlatform(() => null) }']]],
  ['[c1] a re-attach is not answered (the focus-sync / link state is ignored)', [[HF, "    if (s.state === 'attached') report();", '    void s;'], [HF, 'setTimeout(report, 0);', 'void 0;']]],
  ['[c4] the window never reports its focus to the daemon', [[IDX, '    link,\n    { isFocused: () => !win.isDestroyed()', '    { call: async () => undefined, onPush: () => () => {} },\n    { isFocused: () => !win.isDestroyed()']]],
  ['[c2] the client shows a duplicated delivery twice', [[HF, '    if (shown.has(key)) return false;\n', '']]],
  ['[c2] a left client still counts as seen', [[HF, 'isFocused: () => attached && focused,', 'isFocused: () => focused,'], [HF, '      ready = false;\n      focused = false;\n      forgetActive(); // the next', '      ready = false;\n      forgetActive(); // the next']]],
  ['[c1] the open workspace of a left client mutes the next one', [[HF, '      forgetActive(); // the next client', '      void 0; // the next client'], [HF, 'focused = false; // a client\'s focus + open workspace are only what IT said since it attached\n      forgetActive();', 'focused = false;']]],
  ['[c1] the app never re-sends its open workspace on a sync', [[HF, 'if (lastActive !== undefined) void', 'if (false) void']]],
  ['[c3] the daemon never pushes the click as workspace:focus', [[HF, '      if (attached) deps.push(WORKSPACE_FOCUS_CHANNEL, wsId);', '      void wsId;']]],
  ['[c3] the app handles the click itself (no daemon call)', [[HF, "      void client.call('notificationClick', [n.wsId]).catch(() => {});\n", '']]],
  ['[c4] a repeated focus re-runs the sync', [[HF, 'const gained = next && !focused;', 'const gained = next;']]],
  ['[c4] the sync never runs from the client focus', [[HF, '      if (gained) deps.onFocusGained?.();', '      void gained;']]],
  ['[c4] the sync is not wired to the repo sync', [[API, "onFocusGained: () => void syncAllRepos().catch((e) => log.warn('syncAllRepos (focus) failed', e)),", 'onFocusGained: () => {},']]],
  ['[c4] the app never reports its focus', [[HF, "  win.on('focus', report);\n  win.on('blur', report);\n", '']]],
];

let survived = 0;
let aborted = null;
const files = new Map();
const restoreAll = () => { for (const [f, b] of files) fs.writeFileSync(f, b); };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { restoreAll(); process.exit(130); });
const run = () => spawnSync(process.execPath, ['--test', '--experimental-strip-types', ...TESTS], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
try {
  for (const [, edits] of MUTANTS) for (const [f] of edits) { const p = path.join(root, f); if (!files.has(p)) files.set(p, fs.readFileSync(p)); }
  const base = run();
  if (base.status !== 0) throw new Error(`ABORT: the unmutated tests are not green\n${base.stdout.slice(-2000)}`);
  console.log(`baseline green (${/# pass (\d+)/.exec(base.stdout)?.[1]} pass)`);
  for (const [name, edits] of MUTANTS) {
    for (const [f, find, repl] of edits) {
      const p = path.join(root, f);
      const src = fs.readFileSync(p, 'utf8');
      const n = src.split(find).length - 1;
      if (n !== 1) throw new Error(`ABORT: mutant "${name}": target occurs ${n}× in ${f} (want 1)`);
      fs.writeFileSync(p, src.replace(find, () => repl));
    }
    const r = run();
    restoreAll();
    const killed = r.status !== 0;
    if (!killed) survived++;
    console.log(`  ${killed ? 'KILLED  ' : 'SURVIVED'} ${name}`);
  }
} catch (e) { aborted = e.message; } finally { restoreAll(); }
if (aborted) { console.log(aborted); process.exit(2); }
console.log(`\n${MUTANTS.length - survived}/${MUTANTS.length} killed; ${survived} survived`);
process.exit(survived === 0 ? 0 : 1);
