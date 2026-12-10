// #457 — an app ATTACHED to the daemon never loads the store; a frontend-only module it keeps (browser profiles) must not rewrite the daemon's store.json from the empty DEFAULT.
// Real store module, one arm per process. Arms: `unguarded` = the bug (never-loaded store saves over the fleet); `guarded` = setReadOnly refuses and the file is untouched.
// Run: node --experimental-strip-types --import ./scripts/.r2-register.mjs scripts/client-store-readonly-arm.mjs <arm>
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARM = process.argv[2] ?? 'guarded';
const tmpHome = path.join(process.env.E2E_HOME ?? path.join(os.homedir(), '.cache', 'e2e-client-store-readonly'), ARM);
fs.rmSync(tmpHome, { recursive: true, force: true });
fs.mkdirSync(path.join(tmpHome, 'orchestra'), { recursive: true });
process.env.ORCHESTRA_HOME = path.join(tmpHome, '.orchestra');
process.env.HOME = tmpHome;

const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
initPlatform({
  kind: 'headless-e2e-client-store-readonly',
  broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => true,
  isFocused: () => false, hasAttachedUi: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => tmpHome, getLogsDir: () => `${tmpHome}/logs`,
  getAppVersion: () => '0.0.0-e2e', getAppMetrics: () => [],
  isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const STORE_JSON = path.join(tmpHome, 'orchestra', 'store.json');
const fleet = { workspaces: [{ id: 'w1', name: 'w1', kind: 'scratch', repoPath: '', branch: 'w1', worktreePath: '/x', status: 'idle', createdAt: 1, hasInput: false }], repos: [{ path: '/r', name: 'r' }] };
fs.writeFileSync(STORE_JSON, JSON.stringify(fleet));

const { store } = await import(`${REPO}/src/main/store.ts`); // never load()ed — exactly the attached app's store
if (ARM === 'guarded') store.setReadOnly('attached to the daemon');
let refused = null;
try { await store.setBrowserProfiles([{ id: 'p1', name: 'P' }]); } catch (e) { refused = String(e.message ?? e); }
let refusedUpsert = null;
try { await store.upsertWorkspace({ ...fleet.workspaces[0], id: 'w2' }); } catch (e) { refusedUpsert = String(e.message ?? e); }
const after = JSON.parse(fs.readFileSync(STORE_JSON, 'utf8'));
const intact = (after.workspaces ?? []).length === 1 && (after.repos ?? []).length === 1;
console.log(JSON.stringify({ arm: ARM, ok: ARM === 'guarded' ? intact && !!refused && !!refusedUpsert : !intact, intact, refused, refusedUpsert, workspaces: (after.workspaces ?? []).length, repos: (after.repos ?? []).length }));
process.exit(0);
