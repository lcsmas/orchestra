// #762 — argv → request, one test per command, plus the must-fail refusals (decided BEFORE any socket call).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyOf, parseAccountsArgs, printReply, printRefusal } from './accounts-cmd.ts';

const parse = (verb: 'accounts' | 'repos', ...args: string[]) => parseAccountsArgs(verb, args, '/cwd', '/home/u');
const body = (verb: 'accounts' | 'repos', ...args: string[]) => {
  const p = parse(verb, ...args);
  assert.ok(p.ok, JSON.stringify(p));
  return p.request.body;
};
const reason = (verb: 'accounts' | 'repos', ...args: string[]) => {
  const p = parse(verb, ...args);
  assert.equal(p.ok, false, 'must be refused');
  return (p as { refusal: { reason: string } }).refusal.reason;
};

test('accounts / accounts list', () => {
  assert.deepEqual(body('accounts'), { op: 'list' });
  assert.deepEqual(body('accounts', 'list', '--output', 'json'), { op: 'list' });
});
test('accounts add', () => {
  assert.deepEqual(body('accounts', 'add', '--label', 'perso', '--config-dir', '~/.claude-perso', '--inherit-from', 'mc', '--scratch-default'),
    { op: 'add', label: 'perso', configDir: '~/.claude-perso', inheritFrom: 'mc', scratchDefault: true });
  assert.equal(reason('accounts', 'add', '--label', 'x'), 'usage');
});
test('accounts set', () => {
  assert.deepEqual(body('accounts', 'set', 'mc', '--label', 'm', '--no-scratch-default', '--inherit-none'), { op: 'set', account: 'mc', label: 'm', scratchDefault: false, inheritNone: true });
  assert.equal(reason('accounts', 'set', 'mc', '--scratch-default', '--no-scratch-default'), 'usage');
});
test('accounts remove', () => {
  assert.deepEqual(body('accounts', 'remove', 'mc'), { op: 'remove', account: 'mc' });
  assert.equal(reason('accounts', 'remove'), 'usage');
});
test('accounts env set / unset / show', () => {
  assert.deepEqual(body('accounts', 'env', 'set', 'mc', 'ANTHROPIC_API_KEY', '--from-env', 'POOL_KEY'), { op: 'envSet', account: 'mc', name: 'ANTHROPIC_API_KEY', fromEnv: 'POOL_KEY' });
  assert.deepEqual(body('accounts', 'env', 'unset', 'mc', 'A'), { op: 'envUnset', account: 'mc', name: 'A' });
  assert.deepEqual(body('accounts', 'env', 'show', 'mc'), { op: 'envShow', account: 'mc' });
});
test('accounts env-file resolves the path to an absolute one; --clear', () => {
  assert.deepEqual(body('accounts', 'env-file', 'mc', 'rel.env'), { op: 'envFile', account: 'mc', path: '/cwd/rel.env' });
  assert.deepEqual(body('accounts', 'env-file', 'mc', '~/m.env'), { op: 'envFile', account: 'mc', path: '/home/u/m.env' });
  assert.deepEqual(body('accounts', 'env-file', 'mc', '--clear'), { op: 'envFile', account: 'mc', clear: true });
});
test('accounts login / check', () => {
  assert.deepEqual(body('accounts', 'login', 'perso'), { op: 'login', account: 'perso' });
  assert.deepEqual(body('accounts', 'check', 'mc'), { op: 'check', account: 'mc' });
});
test('repos list / set-account', () => {
  assert.deepEqual(body('repos'), { op: 'reposList' });
  assert.deepEqual(body('repos', 'list'), { op: 'reposList' });
  assert.deepEqual(body('repos', 'set-account', 'orchestra', 'perso'), { op: 'reposSetAccount', repo: 'orchestra', account: 'perso' });
  assert.deepEqual(body('repos', 'set-account', 'orchestra', '--default'), { op: 'reposSetAccount', repo: 'orchestra', default: true });
});

test('MUST-FAIL: a secret passed as an argument is refused (exit 2), whatever the verb, and never echoed', () => {
  const secret = 'sk-ant-api03-SUPERSECRETVALUE';
  const cases: string[][] = [
    ['env', 'set', 'mc', 'ANTHROPIC_API_KEY', secret],
    ['env', 'set', 'mc', 'ANTHROPIC_API_KEY', `ANTHROPIC_API_KEY=${secret}`],
    ['env', 'set', 'mc', 'ANTHROPIC_API_KEY', '--value', 'x'],
    ['env', 'set', 'mc', 'ANTHROPIC_API_KEY', '--from-env', secret],
    ['add', '--label', 'x', '--config-dir', '~/x', '--api-key', 'abc'],
    ['add', '--label', 'x', '--config-dir', '~/x', `--token=${secret}`],
    ['env', 'set', 'mc', 'K', 'plainvalue'],
  ];
  for (const argv of cases) {
    const p = parse('accounts', ...argv);
    assert.equal(p.ok, false, argv.join(' '));
    assert.equal((p as { refusal: { reason: string } }).refusal.reason, 'secret-in-argv', argv.join(' '));
    const out = printRefusal((p as { refusal: never }).refusal, 'json');
    assert.equal(out.exit, 2);
    assert.ok(!out.stdout.includes('SUPERSECRETVALUE') && !(out.stderr ?? '').includes('SUPERSECRETVALUE'));
  }
});

test('unknown subcommand / option are refused with usage', () => {
  assert.equal(reason('accounts', 'frobnicate'), 'usage');
  assert.equal(reason('accounts', 'remove', 'mc', '--force'), 'usage');
  assert.equal(reason('accounts', 'env', 'nope', 'mc'), 'usage');
});

test('output: json is ONE document with the named reason and exit; human prints a line on stderr', () => {
  const refused = printReply('remove', { ok: false, reason: 'in-use', error: 'still used', exit: 5 }, 'json');
  assert.equal(refused.exit, 5);
  assert.deepEqual(JSON.parse(refused.stdout), { ok: false, reason: 'in-use', error: 'still used', exit: 5 });
  const human = printReply('remove', { ok: false, reason: 'in-use', error: 'still used', exit: 5 }, 'human');
  assert.equal(human.exit, 5);
  assert.match(human.stderr ?? '', /in-use: still used/);
  const ok = printReply('list', { ok: true, accounts: [] }, 'json');
  assert.equal(ok.exit, 0);
  assert.deepEqual(JSON.parse(ok.stdout), { ok: true, accounts: [] });
  assert.equal(keyOf({ op: 'envSet' }), 'env set');
});
