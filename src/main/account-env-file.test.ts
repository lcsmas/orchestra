// #762 — the env file on a REAL filesystem (0600 vs not) and the launch env it feeds; the wiring into buildSdkEnv is pinned structurally.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountLaunchEnv, readAccountEnvFile } from './account-env-file.ts';
import type { Account } from '../shared/accounts.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-envfile-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const write = (name: string, text: string, mode: number): string => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, text);
  fs.chmodSync(p, mode);
  return p;
};
const codeOf = (rel: string): string => fs.readFileSync(path.join(process.cwd(), rel), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

test('0600 file is read; 0644 / 0640 / 0604 are REFUSED with the mode and no content', () => {
  const ok = readAccountEnvFile(write('ok.env', 'POOL_KEY=sk-secret-1\n', 0o600));
  assert.ok(ok.ok && ok.vars.POOL_KEY === 'sk-secret-1');
  for (const mode of [0o644, 0o640, 0o604]) {
    const r = readAccountEnvFile(write(`m${mode.toString(8)}.env`, 'POOL_KEY=sk-secret-2\n', mode));
    assert.ok(!r.ok && r.reason === 'env-file-mode', `mode ${mode.toString(8)}`);
    assert.match(r.message, /chmod 600/);
    assert.ok(!r.message.includes('sk-secret-2'));
  }
});

test('missing file, a directory and a bad line are refused by name', () => {
  const miss = readAccountEnvFile(path.join(dir, 'nope.env'));
  assert.ok(!miss.ok && miss.reason === 'env-file-missing');
  const asDir = readAccountEnvFile(dir);
  assert.ok(!asDir.ok, 'a directory is not an env file');
  const bad = readAccountEnvFile(write('bad.env', 'A=1\nthis is TOPSECRET\n', 0o600));
  assert.ok(!bad.ok && bad.reason === 'env-file-invalid' && /line\(s\) 2/.test(bad.message) && !bad.message.includes('TOPSECRET'));
});

test('a symlink to a 0644 file is judged by its TARGET (fstat on the opened descriptor)', () => {
  const target = write('t.env', 'A=1\n', 0o644);
  const link = path.join(dir, 'l.env');
  fs.symlinkSync(target, link);
  const r = readAccountEnvFile(link);
  assert.ok(!r.ok && r.reason === 'env-file-mode');
});

const acct = (envFile: string): Account => ({ id: 'mc', label: 'mc', configDir: '/cfg/mc', envFile, env: { ANTHROPIC_API_KEY: '${POOL_KEY}', ANTHROPIC_BASE_URL: '${POOL_URL}' } });

test('launch env: the file feeds the ${VAR} templates and wins over the ambient value', () => {
  const f = write('l1.env', 'POOL_KEY=from-file\nPOOL_URL=https://gw.example\n', 0o600);
  const r = accountLaunchEnv(acct(f), '/h', { POOL_KEY: 'from-ambient' });
  assert.deepEqual(r.set, { ANTHROPIC_API_KEY: 'from-file', ANTHROPIC_BASE_URL: 'https://gw.example' });
  assert.deepEqual(r.strip, ['ANTHROPIC_AUTH_TOKEN']);
});

test('launch env: an unreadable env file FAILS CLOSED — nothing set, no ambient fallback, the warning names the reason', () => {
  const f = write('l2.env', 'POOL_KEY=from-file\n', 0o644);
  const warns: string[] = [];
  const r = accountLaunchEnv(acct(f), '/h', { POOL_KEY: 'from-ambient', POOL_URL: 'https://amb' }, undefined, undefined, (m) => warns.push(m));
  assert.deepEqual(r.set, {});
  assert.deepEqual([...r.strip].sort(), ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']);
  assert.ok(warns.length === 1 && /env-file-mode/.test(warns[0]) && !warns[0].includes('from-file'));
});

test('launch env: no env file → unchanged behaviour (ambient feeds the templates)', () => {
  const a: Account = { id: 'mc', label: 'mc', configDir: '/cfg/mc', env: { ANTHROPIC_API_KEY: '${POOL_KEY}' } };
  assert.deepEqual(accountLaunchEnv(a, '/h', { POOL_KEY: 'amb' }).set, { ANTHROPIC_API_KEY: 'amb' });
  assert.deepEqual(accountLaunchEnv(undefined, '/h', { POOL_KEY: 'amb' }), { set: {}, strip: [] });
});

test('wiring: buildSdkEnv launches through accountLaunchEnv; the store persists envFile; the dialog carries it through a save', () => {
  assert.ok(/accountLaunchEnv\(account, os\.homedir\(\), process\.env, apiKey, baseUrl/.test(codeOf('src/main/agent-sdk.ts')));
  assert.ok(/\.\.\.\(envFile \? \{ envFile \} : \{\}\),/.test(codeOf('src/main/store.ts')));
  const ui = codeOf('src/renderer/components/AccountsSettings.tsx');
  assert.ok(/envFile: a\.envFile,/.test(ui) && /\.\.\.\(r\.envFile \? \{ envFile: r\.envFile \} : \{\}\),/.test(ui), 'a UI save must not drop the CLI-set env file');
  assert.ok(/commitAccounts\(store\.accounts, accounts\)/.test(codeOf('src/main/api-handlers.ts')), 'the dialog and the CLI share ONE save path');
  assert.ok(/route === '\/accountsAdmin'/.test(codeOf('src/main/hooks-server.ts')));
});
