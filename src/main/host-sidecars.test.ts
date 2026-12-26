// #844 (B8) criteria 3, 4, 5 and the wiring of 6 for the host's sidecars (Slack bot, Accès mobile, « Mise à jour disponible »). Electron-free: the real
// secrets file over a fake keyring, the real update monitor + the real `claude update` runner against a fake `claude`, and the composer's source pins
// (host-sidecars.ts is the ONE start/stop the host role calls — the app's index.ts today, the daemon's `hostd` role from #456).

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initPlatform, type OrchestraPlatform } from './platform/index.ts';
import { __resetSecretsCacheForTests, getSlackTokens, setSlackToken, slackTokensSet } from './secrets.ts';
import { createClaudeCodeUpdateMonitor, runClaudeUpdate, updateCommandEnv } from './claude-code-update.ts';
import { SLACK_TOKENS_MISSING, slackTokenVerdict, formatSidecarsLines } from '../shared/host-sidecars.ts';
import type { ClaudeCodeUpdateState } from '../shared/claude-code-update.ts';

const read = (p: string): string => fs.readFileSync(path.join(import.meta.dirname, '../..', p), 'utf8');

// ---- the keyring: unlocked while the human is logged in, locked after a reboot with nobody logged in ----
let dir: string;
let locked = false;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-sidecars-'));
  locked = false;
  __resetSecretsCacheForTests();
  initPlatform({
    kind: 'electron',
    getUserDataDir: () => dir,
    isEncryptionAvailable: () => true,
    getSecretBackend: () => 'fake_keyring',
    encryptString: (plain: string) => Buffer.from(`SEALED:${Buffer.from(plain).toString('hex')}`),
    decryptString: (cipher: Buffer) => {
      if (locked) throw new Error('keyring is locked');
      return Buffer.from(cipher.toString().slice('SEALED:'.length), 'hex').toString();
    },
  } as unknown as OrchestraPlatform);
});
afterEach(() => {
  __resetSecretsCacheForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function verdictNow() {
  const [stored, dec] = await Promise.all([slackTokensSet(), getSlackTokens()]);
  return slackTokenVerdict({ stored, usable: { bot: !!dec.bot, app: !!dec.app } });
}

test('criterion 5: Slack with a locked keyring reads « jetons Slack manquants » (stored but unreadable), and reads fine once unlocked', async () => {
  await setSlackToken('bot', 'xoxb-1111-secret-bot-token-AAAA');
  await setSlackToken('app', 'xapp-1-secret-app-token-BBBB');
  assert.deepEqual(await verdictNow(), { ok: true }, 'control: unlocked keyring ⇒ the process may start');
  locked = true; // the daemon started at boot, before any login
  __resetSecretsCacheForTests();
  assert.deepEqual(await slackTokensSet(), { bot: true, app: true, user: false }, 'both are STORED — the old « stored ⇒ start » check would have spawned the process');
  const v = await verdictNow();
  assert.deepEqual(v, { ok: false, reason: SLACK_TOKENS_MISSING, locked: true });
  assert.equal(SLACK_TOKENS_MISSING, 'jetons Slack manquants');
  // what `orchestra bus-status` shows for it
  const lines = formatSidecarsLines({ host: 'daemon', slack: { state: 'disconnected', reason: v.ok ? '' : v.reason }, phone: { state: 'off' }, update: { kind: 'none' } });
  assert.ok(lines.includes('  slack: disconnected — jetons Slack manquants'), lines.join('\n'));
  locked = false; // the first login unlocks it; the host's recheck (slack-host.ts KEYRING_RECHECK_MS) finds both again
  __resetSecretsCacheForTests();
  assert.deepEqual(await verdictNow(), { ok: true });
});

test('criterion 5: a missing token is the same reason, and not « locked » (no recheck to wait for)', async () => {
  await setSlackToken('bot', 'xoxb-1111-secret-bot-token-AAAA');
  assert.deepEqual(await verdictNow(), { ok: false, reason: SLACK_TOKENS_MISSING, locked: false });
});

// ---- « Mise à jour disponible »: the monitor ticks with no UI attached; `claude update` is the host method ----
function fakeClaude(): { bin: string; versionFile: string } {
  const versionFile = path.join(dir, 'version');
  fs.writeFileSync(versionFile, '2.1.310');
  const bin = path.join(dir, 'claude');
  // `claude update` installs 2.1.322 (what the real command does to the binary the human's PATH resolves)
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "update" ]; then printf 2.1.322 > '${versionFile}'; echo "Successfully updated"; fi\n`, { mode: 0o755 });
  return { bin, versionFile };
}
const installedOf = (versionFile: string) => async () => fs.readFileSync(versionFile, 'utf8').trim();

test('criterion 3: with no UI attached the monitor ticks and keeps the state; `claude update` runs as the host method; the strip reads it on the next attach', async () => {
  const { bin, versionFile } = fakeClaude();
  const pushes: ClaudeCodeUpdateState[] = []; // the window is absent: pushes go nowhere a person reads
  const m = createClaudeCodeUpdateMonitor({
    installed: installedOf(versionFile),
    published: async () => '2.1.322',
    update: () => runClaudeUpdate(bin, { env: updateCommandEnv(), cwd: dir, timeoutMs: 20_000 }),
    push: (s) => void pushes.push(s),
  });
  await m.checkPublished(); // the host's first tick
  await m.checkInstalled(); // …and the 30 s re-read
  // « the strip shows on the next attach »: the attach PULLS the state (claudeCodeUpdate:state), it does not need the push it missed
  assert.deepEqual(m.current(), { kind: 'available', installed: '2.1.310', published: '2.1.322' });
  await m.run(); // `claudeCodeUpdate:run` forwarded to the host (#457) — the real command runner, a fake binary
  assert.deepEqual(m.current(), { kind: 'installed', from: '2.1.310', version: '2.1.322' });
  assert.equal(fs.readFileSync(versionFile, 'utf8'), '2.1.322', 'the command really ran');
  m.acknowledge();
  assert.deepEqual(m.current(), { kind: 'none' });
});

test('criterion 5 must-FAIL: a monitor that never ticked (host stopped) reads « none » although a newer version is published; a `claude update` that installs nothing is « failed », never « installed »', async () => {
  const { versionFile } = fakeClaude();
  const idle = createClaudeCodeUpdateMonitor({ installed: installedOf(versionFile), published: async () => '2.1.322', update: async () => ({ code: 0, stdout: '', stderr: '' }), push: () => {} });
  assert.deepEqual(idle.current(), { kind: 'none' }, 'no tick, no notice');
  const noop = path.join(dir, 'claude-noop');
  fs.writeFileSync(noop, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const m = createClaudeCodeUpdateMonitor({
    installed: installedOf(versionFile),
    published: async () => '2.1.322',
    update: () => runClaudeUpdate(noop, { env: updateCommandEnv(), cwd: dir, timeoutMs: 20_000 }),
    push: () => {},
  });
  await m.checkPublished();
  await m.run();
  assert.equal(m.current().kind, 'failed');
});

// ---- the composition: one start + one stop the host role calls; each sidecar gated by its own setting ----
test('criterion 4: the host starts the three sidecars with ONE call and stops them with ONE call; each is gated by its own setting and a restart rebuilds it', () => {
  const sc = read('src/main/host-sidecars.ts');
  assert.match(sc, /export function startHostSidecars\(\): void \{[\s\S]*startAccesMobileHost\(\);[\s\S]*startSlackBotHost\(\);[\s\S]*startClaudeCodeUpdate\(\);/);
  assert.match(sc, /export function stopHostSidecars\(\): void \{[\s\S]*stopSlackBotHost\(\);[\s\S]*stopAccesMobileHost\(\);[\s\S]*stopClaudeCodeUpdate\(\);/);
  // off ⇒ no process: Slack's reconcile and the phone's apply both stop the child when the setting is off
  const slack = read('src/main/slack-host.ts');
  assert.match(slack, /if \(!s\.enabled\) \{\n\s+stopChild\(\);/);
  assert.match(read('src/main/acces-mobile-host.ts'), /if \(!s\.enabled \|\| !s\.allowedLogin\) \{\n\s+stopChild\(\);/);
  // a token that is stored but does not decrypt (locked keyring) never starts the process: the verdict reads the DECRYPTED tokens, not « stored »
  assert.match(slack, /const \[stored, dec\] = await Promise\.all\(\[slackTokensSet\(\), getSlackTokens\(\)\]\);\n\s+if \(quitting\) return;[^\n]*\n\s+const verdict = slackTokenVerdict\(\{ stored, usable: \{ bot: !!dec\.bot, app: !!dec\.app \} \}\);\n\s+if \(!verdict\.ok\) \{\n\s+stopChild\(\);\n\s+lastReason = verdict\.reason;/);
  // a stop that lands while reconcile awaits the keyring must not leave a process behind (pre-review MAJOR)
  assert.match(slack, /getSlackTokens\(\)\]\);\n\s+if \(quitting\) return;[^\n]*\n\s+const verdict = /);
  // the keyring recheck timer dies with the child (stop, disable, token change)
  assert.match(slack, /function stopChild\(\): void \{[\s\S]*?if \(keyringTimer\) \{\n\s+clearTimeout\(keyringTimer\);\n\s+keyringTimer = null;/);
  // a stop / start cycle in one process starts again: Slack and the phone clear `quitting`, the update monitor is rebuilt
  assert.match(slack, /export function startSlackBotHost\(\): void \{\n\s+registerSlackRead\(\);(?:\n\s+registerSlackReply\(\);)?(?:\n\s+registerSlackEdit\(\);)?(?:\n\s+registerSlackListening\(\);)?\n\s+quitting = false;/);
  assert.match(read('src/main/acces-mobile-host.ts'), /export function startAccesMobileHost\(\): void \{\n\s+quitting = false;/);
  assert.match(read('src/main/claude-code-update-host.ts'), /export function stopClaudeCodeUpdate\(\): void \{[\s\S]*monitor = null;/);
  // the host still starts + stops them from its own boot / shutdown; the daemon calls the same pair
  const hs = read('src/main/host-services.ts'); // the ONE host start list both roles run (#455)
  assert.match(hs, /startHostSidecars\(\);/);
  assert.match(hs, /stopHostSidecars\(\);/);
  // review F1: the role is captured by index.ts BEFORE stripProcessLocalEnv deletes ORCHESTRA_ROLE — a re-read in the host list would always say « app »
  const idx = read('src/main/index.ts');
  assert.match(idx, /setHostSidecarsRole\(ROLE === 'hostd' \? 'daemon' : 'app'\);/);
  assert.ok(idx.indexOf('setHostSidecarsRole(ROLE') < idx.indexOf('stripProcessLocalEnv(process.env)'), 'captured before the env is stripped');
  assert.doesNotMatch(read('src/main/host-sidecars.ts') + hs, /process\.env\.ORCHESTRA_ROLE/, 'no re-read of the stripped variable');
  for (const f of ['src/main/index.ts', 'src/main/host-services.ts', 'src/main/hostd.ts']) {
    assert.doesNotMatch(read(f), /\b(startSlackBotHost|startAccesMobileHost|startClaudeCodeUpdate)\(\)/, `${f}: no second start site`);
  }
});

test('criterion 5: `orchestra bus-status` carries the sidecars block from the host (/busStatus → sidecars)', () => {
  assert.match(read('src/main/hooks-server.ts'), /sidecars: hostSidecarsView\(\),/);
  assert.match(read('src/cli/index.ts'), /formatSidecarsLines\(res\.sidecars as HostSidecarsView\)/);
});
