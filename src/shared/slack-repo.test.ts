// Bot Slack (#816): the repo choice — the parse, the decision, main's re-check, the refusal texts. Pure core.

import test from 'node:test';
import assert from 'node:assert/strict';
import { checkSlackStartRepo, formatRepoRefusal, parseSlackRepoName, projectSlackRepos, resolveSlackRepo, type SlackRepoRow } from './slack-repo.ts';
import type { Account } from './accounts.ts';
import type { RepoEntry } from './types.ts';

const API: SlackRepoRow = { name: 'api-v2', path: '/r/api-v2', hasAccount: true };
const WEB: SlackRepoRow = { name: 'web', path: '/r/web', hasAccount: true };
const BARE: SlackRepoRow = { name: 'bare', path: '/r/bare', hasAccount: false };
const REPOS = [API, WEB, BARE];

test('parseSlackRepoName: "in <name>," / "in <name>:" names a repo; the head is stripped (the bot mention already is)', () => {
  assert.deepEqual(parseSlackRepoName('in api-v2, fix the login'), { name: 'api-v2', text: 'fix the login' });
  assert.deepEqual(parseSlackRepoName('In API-V2: run the tests'), { name: 'API-V2', text: 'run the tests' });
  assert.deepEqual(parseSlackRepoName('in web ,   x'), { name: 'web', text: 'x' });
});

test('parseSlackRepoName: no head ⇒ no name, the text is the request', () => {
  assert.deepEqual(parseSlackRepoName('fix the login'), { name: null, text: 'fix the login' });
  assert.deepEqual(parseSlackRepoName('fix it in api-v2, please'), { name: null, text: 'fix it in api-v2, please' }, 'only a LEADING head names a repo');
});

test('parseSlackRepoName: "in the morning, …" and "in api-v2 …" (no comma) are prose, not a repo name', () => {
  assert.equal(parseSlackRepoName('in the morning, check the logs').name, null);
  assert.equal(parseSlackRepoName('in api-v2 fix the login').name, null);
  assert.equal(parseSlackRepoName('indexing, please').name, null, '"in" must be a word');
});

test('parseSlackRepoName: a Slack autolink around a domain-like name gives the label; an empty rest keeps the text', () => {
  assert.deepEqual(parseSlackRepoName('in <http://api.v2|api.v2>, go'), { name: 'api.v2', text: 'go' });
  assert.deepEqual(parseSlackRepoName('in api-v2,'), { name: 'api-v2', text: 'in api-v2,' });
});

test('resolveSlackRepo: the default repo is used when the mention names none', () => {
  assert.deepEqual(resolveSlackRepo({ text: 'fix it', defaultRepo: WEB.path, repos: REPOS }), { kind: 'use', repoPath: WEB.path, repoName: 'web', text: 'fix it' });
});

test('resolveSlackRepo: a named registered repo wins over the default (case-insensitive)', () => {
  assert.deepEqual(resolveSlackRepo({ text: 'in API-v2, fix it', defaultRepo: WEB.path, repos: REPOS }), { kind: 'use', repoPath: API.path, repoName: 'api-v2', text: 'fix it' });
});

test('resolveSlackRepo: an unknown name lists the registered repos and never falls back to the default', () => {
  const d = resolveSlackRepo({ text: 'in api-v3, fix it', defaultRepo: WEB.path, repos: REPOS });
  assert.deepEqual(d, { kind: 'unknown-repo', name: 'api-v3', registered: ['api-v2', 'web', 'bare'] });
  const text = formatRepoRefusal(d)!;
  for (const n of ['api-v3', 'api-v2', 'web', 'bare']) assert.ok(text.includes(n), n);
  assert.match(text, /Rien n’a été lancé/);
});

test('resolveSlackRepo: two repos with the same name are ambiguous, not "the first"', () => {
  const d = resolveSlackRepo({ text: 'in web, x', defaultRepo: undefined, repos: [WEB, { ...WEB, path: '/other/web' }] });
  assert.equal(d.kind, 'unknown-repo');
  assert.equal((d as { ambiguous?: boolean }).ambiguous, true);
});

test('resolveSlackRepo: a repo with no default Compte is refused by name — named or default', () => {
  assert.deepEqual(resolveSlackRepo({ text: 'in bare, x', defaultRepo: WEB.path, repos: REPOS }), { kind: 'no-account', repoName: 'bare' });
  const viaDefault = resolveSlackRepo({ text: 'x', defaultRepo: BARE.path, repos: REPOS });
  assert.deepEqual(viaDefault, { kind: 'no-account', repoName: 'bare' });
  assert.match(formatRepoRefusal(viaDefault)!, /`bare`.*Compte/);
});

test('resolveSlackRepo: no default (unset, or no longer registered) is a refusal that says which', () => {
  const unset = resolveSlackRepo({ text: 'x', defaultRepo: undefined, repos: REPOS });
  assert.deepEqual(unset, { kind: 'no-default-repo', registered: ['api-v2', 'web', 'bare'] });
  const gone = resolveSlackRepo({ text: 'x', defaultRepo: '/r/deleted', repos: REPOS });
  assert.equal(gone.kind, 'no-default-repo');
  assert.match(formatRepoRefusal(gone)!, /\/r\/deleted/);
  assert.equal(resolveSlackRepo({ text: 'x', defaultRepo: '  ', repos: REPOS }).kind, 'no-default-repo');
});

test('resolveSlackRepo: the default may be held as a repo name when it is unique', () => {
  assert.equal(resolveSlackRepo({ text: 'x', defaultRepo: 'web', repos: REPOS }).kind, 'use');
});

test('formatRepoRefusal: a use decision has no refusal; an empty registry says so', () => {
  assert.equal(formatRepoRefusal({ kind: 'use', repoPath: '/a', repoName: 'a', text: 't' }), null);
  assert.match(formatRepoRefusal(resolveSlackRepo({ text: 'in x, y', defaultRepo: undefined, repos: [] }))!, /aucun dépôt enregistré/);
});

test('checkSlackStartRepo: main refuses a path that is not registered or has no Compte, whatever the process says', () => {
  assert.deepEqual(checkSlackStartRepo(API.path, REPOS), { ok: true });
  assert.deepEqual(checkSlackStartRepo('/etc', REPOS), { ok: false, code: 'unknown-repo', error: 'unknown repo' });
  assert.equal((checkSlackStartRepo(BARE.path, REPOS) as { code: string }).code, 'no-account');
});

test('projectSlackRepos: hasAccount = the repo\'s accountId resolves to an existing Compte (a dangling id has none); sorted by name', () => {
  const acc = [{ id: 'a1', label: 'perso' }] as unknown as Account[];
  const repos = [
    { path: '/r/z', name: 'z', defaultBranch: 'main', accountId: 'a1' },
    { path: '/r/m', name: 'm', defaultBranch: 'main' },
    { path: '/r/d', name: 'd', defaultBranch: 'main', accountId: 'gone' },
  ] as RepoEntry[];
  assert.deepEqual(projectSlackRepos(repos, acc), [
    { name: 'd', path: '/r/d', hasAccount: false },
    { name: 'm', path: '/r/m', hasAccount: false },
    { name: 'z', path: '/r/z', hasAccount: true },
  ]);
});

test('resolveSlackRepo: an exact-case name wins over a case-insensitive twin; a channel link is not a repo name', () => {
  const lower = { ...WEB, name: 'web' };
  const upper = { ...WEB, name: 'Web', path: '/r/Web' };
  assert.equal((resolveSlackRepo({ text: 'in web, x', defaultRepo: undefined, repos: [lower, upper] }) as { repoPath: string }).repoPath, '/r/web');
  assert.equal(parseSlackRepoName('in <#C1|dev>, go').name, null);
});

test('parseSlackRepoName: people named at the head are read past for « in <name>, », and stay in the request', () => {
  assert.deepEqual(parseSlackRepoName('@Quinn L. (U0QUINN01) @U0GONE01: in api-v2, fix it'), { name: 'api-v2', text: '@Quinn L. (U0QUINN01) @U0GONE01: fix it' });
  assert.deepEqual(parseSlackRepoName('<@U0QUINN01> can you check'), { name: null, text: '<@U0QUINN01> can you check' }, 'nothing here removes a mention');
});
