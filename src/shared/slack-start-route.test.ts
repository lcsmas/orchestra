// Bot Slack (#816): fake-Slack tests of the repo step — what Slack sees (thread replies) and what Orchestra does (workspace created or not).
// Each refusal sits beside a passing control that runs the SAME path; mutants are listed at the bottom.

import test from 'node:test';
import assert from 'node:assert/strict';
import { guardSlackStart, routeStartSlackRequest, type SlackStartRequest, type SlackStartResult, type StartSlackRequestPorts } from './slack-start-route.ts';
import type { SlackRepoRow } from './slack-repo.ts';

const REPOS: SlackRepoRow[] = [
  { name: 'api-v2', path: '/r/api-v2', hasAccount: true },
  { name: 'web', path: '/r/web', hasAccount: true },
  { name: 'bare', path: '/r/bare', hasAccount: false },
];

/** A fake Slack thread + a fake Orchestra: replies are what Slack shows, `workspaces` what main created. The start goes through main's guard. */
function world(defaultRepo: string | undefined, repos: SlackRepoRow[] = REPOS) {
  const replies: string[] = [];
  const workspaces: SlackStartRequest[] = [];
  const guarded = guardSlackStart({
    repos: () => repos,
    next: async (req): Promise<SlackStartResult> => {
      workspaces.push(req);
      return { ok: true, id: `ws-${workspaces.length}` };
    },
  });
  const ports: StartSlackRequestPorts = { repos: () => repos, defaultRepo: () => defaultRepo, reply: async (t) => void replies.push(t), start: guarded };
  return { replies, workspaces, ports, guarded };
}
const slackRequest = (text: string) => ({ key: 'T1:C1:1700000000.000100', ts: '1700000000.000100', text });

test('control: no repo named ⇒ the default repo starts one workspace, no refusal reply', async () => {
  const w = world('/r/web');
  const out = await routeStartSlackRequest(slackRequest('<@UBOT> fix the login'), w.ports);
  assert.deepEqual(out, { kind: 'started', id: 'ws-1' });
  assert.deepEqual(w.workspaces, [{ key: 'T1:C1:1700000000.000100', repoPath: '/r/web', prompt: 'fix the login', ts: '1700000000.000100' }]);
  assert.deepEqual(w.replies, []);
});

test('control: a named registered repo is used instead of the default, and its head is not in the prompt', async () => {
  const w = world('/r/web');
  const out = await routeStartSlackRequest(slackRequest('<@UBOT> in api-v2, run the tests'), w.ports);
  assert.equal(out.kind, 'started');
  assert.equal(w.workspaces.length, 1);
  assert.equal(w.workspaces[0].repoPath, '/r/api-v2');
  assert.equal(w.workspaces[0].prompt, 'run the tests');
  assert.deepEqual(w.replies, []);
});

test('unknown repo name ⇒ one thread reply listing the registered repos, NO workspace', async () => {
  const w = world('/r/web');
  const out = await routeStartSlackRequest(slackRequest('<@UBOT> in api-v3, run the tests'), w.ports);
  assert.equal(out.kind, 'refused');
  assert.equal(w.workspaces.length, 0);
  assert.equal(w.replies.length, 1);
  for (const n of ['api-v3', 'api-v2', 'web', 'bare']) assert.ok(w.replies[0].includes(n), `the reply names ${n}`);
});

test('repo with no default Compte ⇒ one reply naming the repo, NO workspace (named and default)', async () => {
  const named = world('/r/web');
  assert.equal((await routeStartSlackRequest(slackRequest('<@UBOT> in bare, x'), named.ports)).kind, 'refused');
  assert.equal(named.workspaces.length, 0);
  assert.equal(named.replies.length, 1);
  assert.match(named.replies[0], /`bare`/);
  const dflt = world('/r/bare');
  assert.equal((await routeStartSlackRequest(slackRequest('<@UBOT> x'), dflt.ports)).kind, 'refused');
  assert.equal(dflt.workspaces.length, 0);
  assert.match(dflt.replies[0], /`bare`/);
});

test('no default repo and none named ⇒ a reply that says where to set it, NO workspace', async () => {
  const w = world(undefined);
  assert.equal((await routeStartSlackRequest(slackRequest('<@UBOT> x'), w.ports)).kind, 'refused');
  assert.equal(w.workspaces.length, 0);
  assert.match(w.replies[0], /Réglages/);
});

test('main re-checks what the process sent: an unregistered path or a Compte-less repo creates nothing, even when the process skipped its own check', async () => {
  const w = world('/r/web');
  const req = (repoPath: string): SlackStartRequest => ({ key: 'k', repoPath, prompt: 'p', ts: '1' });
  assert.deepEqual(await w.guarded(req('/etc')), { ok: false, error: 'unknown repo', code: 'unknown-repo' });
  assert.equal((await w.guarded(req('/r/bare'))).ok, false);
  assert.equal(w.workspaces.length, 0);
  assert.equal((await w.guarded(req('/r/web'))).ok, true, 'control: a registered repo with a Compte passes the same guard');
  assert.equal(w.workspaces.length, 1);
});

test('a start main refuses after the process chose is reported, not swallowed (and nothing is replied as a repo refusal)', async () => {
  const w = world('/r/web');
  const ports = { ...w.ports, start: async (): Promise<SlackStartResult> => ({ ok: false, error: 'create failed' }) };
  assert.deepEqual(await routeStartSlackRequest(slackRequest('x'), ports), { kind: 'failed', error: 'create failed' });
  assert.deepEqual(w.replies, []);
});

test('a bare mention (empty prompt) starts nothing', async () => {
  const w = world('/r/web');
  assert.deepEqual(await routeStartSlackRequest(slackRequest('<@UBOT>'), w.ports), { kind: 'failed', error: 'empty prompt' });
  assert.equal(w.workspaces.length, 0);
});
