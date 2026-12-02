// #762 — the pure rules of `orchestra accounts …`: one test per rule (the mutants in scripts/accounts-admin-mutants.mjs break exactly one each).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_EXIT, checkAccount, envRows, checkRefusal, envFileModeProblem, parseEnvFile, planAdd, planEnvFile, planEnvSet, planEnvUnset, planRemove,
  planRepoAccount, planSet, resolveAccount, resolveRepo, scanArgvForSecrets, templateFor, templateVar,
} from './accounts-admin.ts';
import type { Account } from './accounts.ts';

const mc: Account = { id: 'a-mc', label: 'mc', configDir: '~/.claude-mc', inherit: { settings: true, skills: ['x'] } };
const perso: Account = { id: 'a-perso', label: 'perso', configDir: '~/.claude-perso' };
const accounts = [mc, perso];
const none = { pinnedWorkspaces: 0, repos: 0 };
const refused = (r: { ok: boolean }, reason: string) => {
  assert.equal(r.ok, false);
  assert.equal((r as unknown as { reason: string }).reason, reason);
};

test('add: new account with label + dir, inherit copied from another account', () => {
  const r = planAdd(accounts, { id: 'n1', label: 'new', configDir: '~/.claude-new', inheritFrom: 'mc' });
  assert.ok(r.ok);
  assert.equal(r.accounts.length, 3);
  assert.deepEqual(r.account?.inherit, { settings: true, skills: ['x'] });
  assert.equal(r.account?.env, undefined);
});

test('add: duplicate label and duplicate config dir are refused with a named reason', () => {
  refused(planAdd(accounts, { id: 'n', label: 'MC', configDir: '~/.claude-z' }), 'duplicate-label');
  refused(planAdd(accounts, { id: 'n', label: 'z', configDir: '~/.claude-mc' }), 'duplicate-config-dir');
  refused(planAdd(accounts, { id: 'n', label: '', configDir: '~/z' }), 'usage');
  refused(planAdd(accounts, { id: 'n', label: 'z', configDir: '~/z', inheritFrom: 'ghost' }), 'unknown-account');
});

test('add --scratch-default clears the flag elsewhere (at most one)', () => {
  const r = planAdd([{ ...mc, scratchDefault: true }, perso], { id: 'n', label: 'z', configDir: '~/z', scratchDefault: true });
  assert.ok(r.ok);
  assert.deepEqual(r.accounts.filter((a) => a.scratchDefault).map((a) => a.id), ['n']);
});

test('set: label / dir / scratch / inherit; nothing to change is a usage refusal', () => {
  const r = planSet(accounts, 'perso', { label: 'personal', configDir: '~/.claude-p2', scratchDefault: true, inheritFrom: 'mc' }, { pinnedWorkspaces: 2, repos: 0 });
  assert.ok(r.ok);
  assert.equal(r.account?.label, 'personal');
  assert.equal(r.account?.scratchDefault, true);
  assert.deepEqual(r.account?.inherit, mc.inherit);
  assert.ok(r.notes.some((n) => /migrate-account/.test(n)), 'a dir change with pinned workspaces says their transcripts stay behind');
  assert.ok(r.notes.some((n) => /restart/.test(n)), 'says what needs an agent restart');
  refused(planSet(accounts, 'perso', {}, none), 'usage');
  refused(planSet(accounts, 'perso', { label: 'mc' }, none), 'duplicate-label');
  refused(planSet(accounts, 'ghost', { label: 'x' }, none), 'unknown-account');
  const moved = planSet([{ ...mc, scratchDefault: true }, perso], 'perso', { scratchDefault: true }, none);
  assert.ok(moved.ok);
  assert.deepEqual(moved.accounts.filter((a) => a.scratchDefault).map((a) => a.id), ['a-perso'], 'at most one scratch default');
  const none2 = planSet(accounts, 'mc', { inheritNone: true }, none);
  assert.ok(none2.ok);
  assert.equal(none2.account?.inherit, undefined);
});

test('remove: refused while a workspace or a repo uses it', () => {
  refused(planRemove(accounts, 'mc', { pinnedWorkspaces: 1, repos: 0 }), 'in-use');
  refused(planRemove(accounts, 'mc', { pinnedWorkspaces: 0, repos: 2 }), 'in-use');
  const r = planRemove(accounts, 'mc', none);
  assert.ok(r.ok);
  assert.deepEqual(r.accounts.map((a) => a.id), ['a-perso']);
});

test('refs: id, then unique label (case-insensitive); an ambiguous label is refused', () => {
  assert.equal((resolveAccount(accounts, 'a-mc') as { item: Account }).item.id, 'a-mc');
  assert.equal((resolveAccount(accounts, 'PERSO') as { item: Account }).item.id, 'a-perso');
  refused(resolveAccount([mc, { ...perso, label: 'MC' }], 'mc'), 'ambiguous-account');
  refused(resolveAccount(accounts, ''), 'usage');
  refused(resolveRepo([{ path: '/a/x', name: 'x' }, { path: '/b/x', name: 'x' }], 'x'), 'ambiguous-repo');
  refused(resolveRepo([], '/nope'), 'unknown-repo');
});

test('env set: writes the template ${VAR} and NOTHING else', () => {
  const r = planEnvSet(accounts, 'mc', 'ANTHROPIC_API_KEY', 'MC_POOL_KEY', none);
  assert.ok(r.ok);
  assert.deepEqual(r.account?.env, { ANTHROPIC_API_KEY: '${MC_POOL_KEY}' });
  assert.equal(templateFor('MC_POOL_KEY'), '${MC_POOL_KEY}');
  assert.equal(templateVar('${MC_POOL_KEY}'), 'MC_POOL_KEY');
  assert.equal(templateVar('sk-ant-literal'), null);
});

test('env set: a secret as NAME or as the variable is refused and never echoed; bad names refused', () => {
  const secret = 'sk-ant-api03-AAAAAAAAAAAAAAAA';
  for (const r of [planEnvSet(accounts, 'mc', 'ANTHROPIC_API_KEY', secret, none), planEnvSet(accounts, 'mc', secret, 'X', none)]) {
    refused(r, 'secret-in-argv');
    assert.ok(!JSON.stringify(r).includes(secret), 'the refusal does not echo the secret');
  }
  refused(planEnvSet(accounts, 'mc', 'CLAUDE_CONFIG_DIR', 'X', none), 'invalid-name');
  refused(planEnvSet(accounts, 'mc', '1BAD', 'X', none), 'invalid-name');
  refused(planEnvSet(accounts, 'mc', 'OK', 'has space', none), 'invalid-name');
});

test('env unset removes one entry; an absent one is refused', () => {
  const withEnv = [{ ...mc, env: { A: '${A}', B: '${B}' } }, perso];
  const r = planEnvUnset(withEnv, 'mc', 'A', none);
  assert.ok(r.ok);
  assert.deepEqual(r.account?.env, { B: '${B}' });
  const last = planEnvUnset([{ ...mc, env: { A: '${A}' } }], 'mc', 'A', none);
  assert.ok(last.ok);
  assert.equal(last.account?.env, undefined);
  refused(planEnvUnset(accounts, 'mc', 'A', none), 'invalid-name');
});

test('env-file: records the PATH only, absolute; --clear drops it', () => {
  const r = planEnvFile(accounts, 'mc', '/home/u/.mc.env', none);
  assert.ok(r.ok);
  assert.equal(r.account?.envFile, '/home/u/.mc.env');
  refused(planEnvFile(accounts, 'mc', 'rel/path', none), 'usage');
  const c = planEnvFile([{ ...mc, envFile: '/x' }], 'mc', null, none);
  assert.ok(c.ok);
  assert.equal(c.account?.envFile, undefined);
});

test('repo account: by path or name, an account by label; --default clears; unknown refused', () => {
  const repos = [{ path: '/w/orchestra', name: 'orchestra', accountId: 'a-mc' }];
  const r = planRepoAccount(accounts, repos, 'orchestra', 'perso');
  assert.ok(r.ok);
  assert.equal(r.accountId, 'a-perso');
  const d = planRepoAccount(accounts, repos, '/w/orchestra', null);
  assert.ok(d.ok);
  assert.equal(d.accountId, null);
  refused(planRepoAccount(accounts, repos, 'orchestra', 'ghost'), 'unknown-account');
  refused(planRepoAccount(accounts, repos, 'ghost', 'mc'), 'unknown-repo');
});

test('secrets in argv: value flags, --flag=secret and secret-shaped tokens are refused; names and paths pass', () => {
  for (const argv of [['--value', 'x'], ['--api-key=abc'], ['--token', 'abc'], ['sk-ant-api03-ZZZZZZZZZZ'], ['--label=ghp_abcdefghijklmnop'], ['eyJhbGciOiJIUzI1NiJ9abc']]) {
    refused(scanArgvForSecrets(argv) ?? { ok: true }, 'secret-in-argv');
  }
  assert.equal(scanArgvForSecrets(['--from-env', 'MC_POOL_KEY', '/home/u/.mc.env', 'ANTHROPIC_API_KEY', 'mc']), null);
  const leak = scanArgvForSecrets(['sk-ant-api03-ZZZZZZZZZZ']);
  assert.ok(!JSON.stringify(leak).includes('ZZZZZZZZZZ'));
});

test('env file: owner-only regular file only (0600 ok; 0640/0644/0604/0666 and a foreign owner refused)', () => {
  assert.equal(envFileModeProblem({ isFile: true, mode: 0o100600, uid: 1000 }, 1000), null);
  assert.equal(envFileModeProblem({ isFile: true, mode: 0o100400, uid: 1000 }, 1000), null);
  for (const mode of [0o100640, 0o100644, 0o100604, 0o100666, 0o100660]) assert.match(envFileModeProblem({ isFile: true, mode, uid: 1000 }, 1000) ?? '', /chmod 600/);
  assert.match(envFileModeProblem({ isFile: true, mode: 0o100600, uid: 0 }, 1000) ?? '', /owned by/);
  assert.match(envFileModeProblem({ isFile: false, mode: 0o040700, uid: 1000 }, 1000) ?? '', /regular/);
});

test('env file parse: NAME=value, export, quotes, comments; a bad line is reported by NUMBER, never its text', () => {
  const p = parseEnvFile('# c\nA=1\nexport B="two words"\nC=\'x\'\n\nnot a line SECRETTEXT\n');
  assert.deepEqual(p.vars, { A: '1', B: 'two words', C: 'x' });
  assert.deepEqual(p.badLines, [6]);
});

const base = { home: '/h', ambient: {} as Record<string, string>, fileVars: null, hasStoredKey: false, hasStoredBaseUrl: false, loginPresent: false };

test('check: the pool account → api-key + custom base URL from the env file, no value in the result', () => {
  const account: Account = { ...mc, env: { ANTHROPIC_API_KEY: '${POOL_KEY}', ANTHROPIC_BASE_URL: '${POOL_URL}' }, envFile: '/h/.mc.env' };
  const r = checkAccount({ ...base, account, fileVars: { POOL_KEY: 'sk-VALUE-NEVER-PRINTED', POOL_URL: 'https://gw.example' } });
  assert.equal(r.ok, true);
  assert.equal(r.credential, 'api-key');
  assert.equal(r.baseUrl, 'custom');
  assert.ok(!JSON.stringify(r).includes('VALUE-NEVER-PRINTED') && !JSON.stringify(r).includes('gw.example'));
  assert.equal(checkRefusal(r), null);
});

test('check: a template that does not resolve is refused (exit 6, names the variable)', () => {
  const account: Account = { ...mc, env: { ANTHROPIC_API_KEY: '${POOL_KEY}' } };
  const r = checkAccount({ ...base, account });
  assert.equal(r.ok, false);
  const ref = checkRefusal(r);
  assert.equal(ref?.reason, 'unresolved-template');
  assert.match(ref?.error ?? '', /POOL_KEY/);
  assert.equal(ADMIN_EXIT[ref!.reason], 6);
});

test('check: OAuth login in the dir → oauth, the ambient API key is reported as NOT inherited; no login + no key → no-credential', () => {
  const ok = checkAccount({ ...base, account: perso, ambient: { ANTHROPIC_API_KEY: 'ambient' }, loginPresent: true });
  assert.equal(ok.credential, 'oauth');
  assert.ok(ok.stripped.includes('ANTHROPIC_API_KEY'));
  const none3 = checkAccount({ ...base, account: perso });
  assert.equal(checkRefusal(none3)?.reason, 'no-credential');
});

test('check: an unreadable env file FAILS CLOSED — no ambient fallback, the env file reason leads', () => {
  const account: Account = { ...mc, env: { ANTHROPIC_API_KEY: '${POOL_KEY}' }, envFile: '/h/.mc.env' };
  const r = checkAccount({ ...base, account, ambient: { POOL_KEY: 'from-ambient' }, envFileProblem: { reason: 'env-file-mode', message: 'mode 644' } });
  assert.equal(r.ok, false);
  assert.notEqual(r.credential, 'api-key');
  assert.equal(checkRefusal(r)?.reason, 'env-file-mode');
});

test('env show/check: a literal typed in the UI is reported as a literal and its text is never in the rows', () => {
  const rows = envRows({ env: { A: 'literal-value-xyz', B: '${B}' } }, '/h', null, { B: 'b' });
  assert.equal(rows[0].kind, 'literal');
  assert.equal(rows[0].template, null);
  assert.ok(!JSON.stringify(rows).includes('literal-value-xyz'));
  assert.equal(rows[1].template, '${B}');
  assert.equal(rows[1].resolved, true);
});
