// #458 criterion 6 — an account-login window / an open call asked of a DAEMON host with no desktop client attached is refused with « open Orchestra » (never run on the daemon's display).
// Real `dispatchLoginUrlRequest` (the route `orchestra login-url` and the login modal reach) over the real funnel `openOnClient`.
//   node --experimental-strip-types --import ./scripts/.r2-register.mjs scripts/no-client-refuse-probe.mjs   → RC 0 when refused, last line `{"refuse": {...}}`
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'no-client-refuse-'));
process.env.ORCHESTRA_HOME = path.join(home, '.orchestra');
process.env.HOME = home;
process.env.ORCHESTRA_ROLE = 'hostd'; // the daemon: its display is never the user's
fs.mkdirSync(process.env.ORCHESTRA_HOME, { recursive: true });
const opened = [];
let window = false;
const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
initPlatform({
  kind: 'headless-no-client-refuse', broadcast: (ch, ...a) => void opened.push(['broadcast', ch, ...a]), broadcastPtyData: () => false, canBroadcast: () => window, isFocused: () => false,
  notify: () => {}, openExternal: (u) => void opened.push(['openExternal', u]), showItemInFolder: () => {}, openPath: async () => '', openAccountLoginUrl: (...a) => void opened.push(['openAccountLoginUrl', ...a]), closeAccountLogin: () => {},
  getUserDataDir: () => process.env.ORCHESTRA_HOME, getLogsDir: () => `${process.env.ORCHESTRA_HOME}/logs`, getAppVersion: () => '0', getAppMetrics: () => [],
  isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});
const { store } = await import(`${REPO}/src/main/store.ts`);
const { dispatchLoginUrlRequest } = await import(`${REPO}/src/main/login-url.ts`);
await store.load?.();
await store.setAccounts?.([{ id: 'acc-1', label: 'perso', configDir: path.join(home, 'cfg') }]);
const login = await dispatchLoginUrlRequest({ accountId: 'acc-1', url: 'https://claude.ai/oauth/authorize?x=1' });
const external = await dispatchLoginUrlRequest({ accountId: 'acc-1', url: 'https://example.com/docs' });
const after = opened.length;
window = true; // the desktop client attaches: the SAME call is now pushed (to the client), still never run on the daemon
const pushed = await dispatchLoginUrlRequest({ accountId: 'acc-1', url: 'https://claude.ai/oauth/authorize?x=2' });
const out = { login, external, openedOnDaemonDisplay: opened.filter((o) => o[0] !== 'broadcast').length, afterRefusal: after, pushed, pushes: opened.filter((o) => o[0] === 'broadcast' && o[1] === 'host:open').length };
fs.rmSync(home, { recursive: true, force: true });
console.log(JSON.stringify({ refuse: out }));
const ok = login.ok === false && /open Orchestra/.test(login.error) && external.ok === false && /open Orchestra/.test(external.error)
  && out.openedOnDaemonDisplay === 0 && pushed.ok === true && out.pushes === 1;
process.exit(ok ? 0 : 1);
