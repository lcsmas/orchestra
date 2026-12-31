import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClientTerminals, type TerminalDeps } from './hostd-terminals.ts';

// #457 review round 1 — (2) an attached app's store never writes; (3) the account login runs IN THE APP against the daemon's records.
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const E2E_HOME = path.join(os.homedir(), '.cache', `e2e-client-store-readonly-unit-${process.pid}`);
test.after(() => fs.rmSync(E2E_HOME, { recursive: true, force: true }));

function storeArm(arm: string): Record<string, unknown> {
  const out = execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', path.join(REPO, 'scripts', '.r2-register.mjs'), path.join(REPO, 'scripts', 'client-store-readonly-arm.mjs'), arm], {
    encoding: 'utf8', timeout: 120_000, cwd: REPO, env: { ...process.env, E2E_HOME }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const line = out.trim().split('\n').filter(Boolean).pop();
  assert.ok(line, `arm ${arm} produced no output — the rig did not run`);
  const r = JSON.parse(line) as Record<string, unknown>;
  assert.equal(r.arm, arm);
  return r;
}

test('client-store-wipe — an attached app (store read-only) refuses profile / workspace writes and store.json keeps the fleet', () => {
  const r = storeArm('guarded');
  assert.equal(r.intact, true, 'the daemon\'s workspaces + repos are untouched');
  assert.match(String(r.refused), /read-only/);
  assert.match(String(r.refusedUpsert), /read-only/);
  assert.equal(r.ok, true);
});

test('client-store-wipe (must-FAIL arm) — WITHOUT the guard the never-loaded store rewrites store.json from the empty DEFAULT', () => {
  const r = storeArm('unguarded');
  assert.equal(r.intact, false, 'the bug reproduces: the repos are gone from disk');
  assert.equal(r.repos, 0);
});

// ── the terminals ──────────────────────────────────────────────────────────────────────────────────────────
function deps(over: Partial<TerminalDeps> = {}) {
  const started: Array<Record<string, unknown>> = [];
  const calls: Array<[string, unknown[]]> = [];
  const running = new Set<string>();
  const log: string[] = [];
  const d: TerminalDeps = {
    call: async (m, a) => {
      calls.push([m, a]);
      if (m === 'listAccounts') return [{ id: 'a1', label: 'Perso', configDir: '/cfg/a1' }];
      return undefined;
    },
    startPty: async (o) => void (started.push(o as Record<string, unknown>), running.add(o.id)),
    isRunning: (id) => running.has(id),
    stopPty: (id) => void (running.delete(id), log.push(`stop ${id}`)),
    repaintPty: (id) => void log.push(`repaint ${id}`),
    resizePty: (id, c, r) => void log.push(`resize ${id} ${c}x${r}`),
    loginShellArgv: (s) => ({ command: 'sh', args: ['-ilc', s] }),
    accountConfigDir: (a) => a.configDir as string,
    armLoginWatch: (_a, cb) => void (log.push('arm'), (d as { fire?: () => void }).fire = cb),
    cancelLoginWatch: (id) => void log.push(`cancel ${id}`),
    installLoginBrowserShim: () => '/shim',
    hookSocketPath: () => '/home/o/.orchestra/hooks.sock',
    closeAccountLogin: (id) => void log.push(`close ${id}`),
    loginDone: (id) => void log.push(`done ${id}`),
    mkdir: async (dir) => void log.push(`mkdir ${dir}`),
    openLoginUrl: (id, url, label) => void log.push(`window ${id} ${url} ${label}`),
    isClaudeAuthUrl: (u) => u.includes('claude.ai'),
    openExternal: (u) => void log.push(`external ${u}`),
    shellName: 'zsh', pathDelimiter: ':', envPath: '/usr/bin',
    ...over,
  };
  return { d, started, calls, log, running };
}

test('pty-stubs — account login runs in the app: the account\'s config dir, the shim, the daemon\'s hook socket; the login watch refreshes the daemon', async () => {
  const { d, started, calls, log } = deps();
  const t = createClientTerminals(d);
  await t.accountLoginStart('a1', 100, 30);
  const s = started[0] as { id: string; cwd: string; args: string[]; extraEnv: Record<string, string> };
  assert.equal(s.id, 'account-login:a1');
  assert.equal(s.cwd, '/cfg/a1');
  assert.match(s.args[1], /claude \/login$/);
  assert.equal(s.extraEnv.CLAUDE_CONFIG_DIR, '/cfg/a1');
  assert.equal(s.extraEnv.ORCHESTRA_SOCK, '/home/o/.orchestra/hooks.sock');
  assert.equal(s.extraEnv.PATH, '/shim:/usr/bin');
  assert.ok(log.includes('mkdir /cfg/a1') && log.includes('arm'));
  (d as unknown as { fire: () => void }).fire(); // the token landed
  assert.deepEqual(log.slice(-3), ['stop account-login:a1', 'close a1', 'done a1']);
  assert.ok(calls.some((c) => c[0] === 'refreshAccounts'), 'the daemon is told to re-read the account');
  await t.accountLoginStop('a1');
  assert.ok(log.includes('cancel a1'));
});

test('pty-stubs — a link clicked in the login terminal: a Claude auth page in the account window, anything else external, a non-web url refused', async () => {
  const { d, log } = deps();
  const t = createClientTerminals(d);
  await t.accountLoginOpenUrl('a1', 'https://claude.ai/oauth');
  await t.accountLoginOpenUrl('a1', 'https://example.com');
  assert.deepEqual(log, ['window a1 https://claude.ai/oauth Perso', 'external https://example.com']);
  await assert.rejects(t.accountLoginOpenUrl('a1', 'file:///etc/passwd'), /not a web url/);
});

test('pty-stubs — the app wires it: setReadOnly at the role decision, createClientTerminals into installForwarders (no stubs)', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'main', 'index.ts'), 'utf8');
  assert.match(src, /attachAsClient = true;[^]*?store\.setReadOnly\(/);
  assert.match(src, /installForwarders\(ipcMain, fleet, METHOD_IPC_CHANNELS, \{ \.\.\.terminals, \.\.\.appLocal \}\)/);
  assert.ok(!/TERMINAL_STUBS/.test(fs.readFileSync(path.join(REPO, 'src', 'main', 'hostd-methods.ts'), 'utf8')));
});
