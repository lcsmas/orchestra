// #458 criterion 5 — the activity spool of a member DRAINS with no client attached (the #139 arm: the old gate left no `.cursor`).
// Real `startEventsSpool` + real `applyAgentEvent` + a real store, a platform whose window is ABSENT (`canBroadcast` false). A hook-shaped
// line is appended to a member's spool; the reader must apply it (status `running`) and persist its cursor (`<ws>.cursor`).
//   node --experimental-strip-types --import ./scripts/.r2-register.mjs scripts/no-client-spool-probe.mjs [--old-gate]
//   RC 0 = drained (the product); RC 1 = nothing drained (the old gate). The result line is `{"spool": {...}}`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const oldGate = process.argv.includes('--old-gate');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'no-client-spool-'));
process.env.ORCHESTRA_HOME = path.join(home, '.orchestra');
process.env.HOME = home;
fs.mkdirSync(process.env.ORCHESTRA_HOME, { recursive: true });
if (oldGate) {
  register(pathToFileURL(`${REPO}/scripts/session-budget/mutants.mjs`).href, { parentURL: import.meta.url, data: { mutant: 'nc-spool-old-gate' } });
  globalThis.__ncUi = () => false; // the old `platform.hasAttachedUi()` with no window
}
const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
initPlatform({
  kind: 'headless-no-client-spool',
  broadcast: () => {}, broadcastPtyData: () => false, canBroadcast: () => false, isFocused: () => false,
  notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => process.env.ORCHESTRA_HOME, getLogsDir: () => `${process.env.ORCHESTRA_HOME}/logs`, getAppVersion: () => '0.0.0-spool',
  getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});
const { store } = await import(`${REPO}/src/main/store.ts`);
const spool = await import(`${REPO}/src/main/events-spool.ts`);
const WS = 'ws-no-client-spool';
await store.load?.();
await store.upsertWorkspace({ id: WS, name: 'spool-member', kind: 'scratch', repoPath: '', worktreePath: home, status: 'idle', createdAt: Date.now(), hasInput: false });
spool.startEventsSpool();
const dir = spool.getEventsDir();
fs.appendFileSync(path.join(dir, `${WS}.jsonl`), `${JSON.stringify({ seq: 1, event: 'submit' })}\n`);
const cursor = path.join(dir, `${WS}.cursor`);
const t0 = Date.now();
while (Date.now() - t0 < 4000 && !fs.existsSync(cursor)) await new Promise((r) => setTimeout(r, 50));
const out = {
  oldGate,
  cursorWritten: fs.existsSync(cursor),
  cursor: fs.existsSync(cursor) ? JSON.parse(fs.readFileSync(cursor, 'utf8')) : null,
  status: store.getWorkspace(WS)?.status ?? null,
  hasAttachedUiDeleted: !('hasAttachedUi' in (await import(`${REPO}/src/main/platform/index.ts`)).platform),
};
spool.stopEventsSpool();
fs.rmSync(home, { recursive: true, force: true });
console.log(JSON.stringify({ spool: out }));
process.exit(out.cursorWritten && out.cursor?.lastSeq === 1 && out.status === 'running' ? 0 : 1);
