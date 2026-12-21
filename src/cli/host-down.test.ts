// #460 criterion 5 — « with the keyring locked at boot, `orchestra bus-status` names what is down (Slack, accounts) and why ». The built CLI prints the `down:` block a host serves in its
// `/busStatus` reply; the block's content comes from the REAL shared pieces the host uses (hostDownItems over the real `checkAccount` problems + Slack's own reason string).
// Not covered here: the Electron half (hooks-server `/busStatus` ← collectHostDown) — pinned by the binding test below, driven for real by the packaged daemon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatDownLines, hostDownItems } from '../shared/host-down.ts';
import { checkAccount } from '../shared/accounts-admin.ts';
import type { Account } from '../shared/accounts.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..', '..');
const CLI = path.join(ROOT, 'dist-electron', 'cli.js');
const needsBuild = { skip: fs.existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };

/** An account whose env needs `${ANTHROPIC_KEY_X}` that nobody can supply at boot (the secret lives in the locked keyring / the logged-in shell). */
const ACCOUNT = { id: 'acc-1', label: 'work', configDir: '~/.claude-work', env: { ANTHROPIC_API_KEY: '${ANTHROPIC_KEY_X}' } } as unknown as Account;

function downBlock(keyring: Parameters<typeof hostDownItems>[0]['keyring'], slack: Parameters<typeof hostDownItems>[0]['slack']) {
  const chk = checkAccount({ account: ACCOUNT, home: '/home/x', ambient: {}, fileVars: null, hasStoredKey: false, hasStoredBaseUrl: false, loginPresent: false });
  assert.equal(chk.ok, false, 'precondition: the account cannot start a session');
  return hostDownItems({ keyring, slack, accounts: [{ label: ACCOUNT.label, problems: chk.problems.map((p) => p.message) }] });
}

function busStatus(down: unknown): Promise<{ code: number; stdout: string; stderr: string }> {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'host-down-'));
  const sock = path.join(dir, 's.sock');
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/busStatus' ? { ok: true, busAvailable: true, counters: [], displayRunId: 'r1', runExists: false, ...(down === undefined ? {} : { down }) } : {}));
    });
  });
  return new Promise((resolve) => {
    server.listen(sock, () => {
      const p = spawn(process.execPath, [CLI, 'bus', 'status', '--run', 'r1'], { env: { PATH: process.env.PATH, HOME: dir, ORCHESTRA_HOME: dir, ORCHESTRA_SOCK: sock, ORCHESTRA_NO_AUTOSTART: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      p.stdout.on('data', (d) => (stdout += d));
      p.stderr.on('data', (d) => (stderr += d));
      p.on('close', (code) => {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
  });
}

test('#460 locked keyring at boot: `orchestra bus-status` names Slack and the account, each with its reason and the keyring cause', needsBuild, async () => {
  const items = downBlock('locked-service', { state: 'disconnected', reason: 'jetons Slack manquants' });
  const r = await busStatus(items);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^down: 2 — slack, account work$/m);
  assert.match(r.stdout, /^ {2}slack: jetons Slack manquants — keyring locked since boot — comes back at the first login$/m);
  assert.match(r.stdout, /^ {2}account work: .*ANTHROPIC_API_KEY.*ANTHROPIC_KEY_X.* — keyring locked since boot/m);
});

test('#460 must-FAIL control: an unlocked keyring never blames it; nothing down prints « down: nothing » (not silence)', needsBuild, async () => {
  const unlocked = await busStatus(downBlock('unlocked-service', { state: 'disconnected', reason: 'jetons Slack manquants' }));
  assert.match(unlocked.stdout, /^ {2}slack: jetons Slack manquants$/m);
  assert.doesNotMatch(unlocked.stdout, /keyring locked/);
  const none = await busStatus(hostDownItems({ keyring: 'locked-service', slack: { state: 'connected' }, accounts: [] }));
  assert.match(none.stdout, /^down: nothing$/m);
  const older = await busStatus(undefined);
  assert.doesNotMatch(older.stdout, /^down:/m, 'an older host sends no block → no line');
});

test('formatDownLines: one line per item, header counts them', () => {
  assert.deepEqual(formatDownLines([{ what: 'slack', why: 'x' }]), ['down: 1 — slack', '  slack: x']);
});

test('binding: the host\'s /busStatus serves `down` from collectHostDown, which reads Slack\'s health, every account check and the boot keyring decision', () => {
  const hooks = fs.readFileSync(path.join(ROOT, 'src/main/hooks-server.ts'), 'utf8');
  assert.match(hooks, /const down = await collectHostDown\(\)/);
  assert.match(hooks, /\.\.\.\(down \? \{ down \} : \{\}\)/);
  const hd = fs.readFileSync(path.join(ROOT, 'src/main/host-down.ts'), 'utf8');
  for (const needle of ['slackBotView()', 'checkAccountNow(a)', 'keyringSelectionReason()', 'hostDownItems(']) assert.ok(hd.includes(needle), needle);
});
