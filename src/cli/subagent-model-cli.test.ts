// #728 — end to end with the BUILT `orchestra` (dist-electron/cli.js): the installed hook of a loop member denies an Agent call on another model (exit 2) and its `orchestra fanout subagent-model-refused` call lands the typed event in
// the loop run's journal, found through the member's own env (own id → the loop's run); the same call from a member of a coordinator-led run writes nothing. The unit halves: src/shared/subagent-model.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newState, stateFile, updateState } from '../shared/fanout-state.ts';
import { readEvents, eventsFile } from '../shared/fanout-loop-events.ts';
import { HOOK_SUBAGENT_MODEL_CMD, SUBAGENT_MODEL_GUARD_SCRIPT, subagentModelSentinel } from '../shared/subagent-model-guard.ts';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist-electron', 'cli.js');
const needsBuild = { skip: existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };
const LEAD = '55555555-0000-4000-8000-000000000001', LOOP = '11111111-0000-4000-8000-000000000001', A = '22222222-0000-4000-8000-00000000000a';
const OPS = '33333333-0000-4000-8000-000000000001', W1 = '44444444-0000-4000-8000-000000000001';

function world(t: { after: (fn: () => void) => void }): { home: string; hook: (who: string, run: string, model: string) => { code: number | null; stderr: string } } {
  const home = mkdtempSync(path.join(os.tmpdir(), 'subagent-model-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, 'userData', 'orchestra'), { recursive: true });
  const ws = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, ...extra });
  writeFileSync(path.join(home, 'userData', 'orchestra', 'store.json'), JSON.stringify({ workspaces: [
    ws(LEAD, 'lead', { kind: 'scratch', delegates: true }), ws(LOOP, 'loop', { parentId: LEAD, ownsRun: true, noAgent: true }), ws(A, 'impl-a', { parentId: LOOP }),
    ws(OPS, 'ops', { parentId: LEAD, ownsRun: true }), ws(W1, 'w1', { parentId: OPS }),
  ] }));
  for (const run of [LOOP, OPS]) updateState(stateFile(home, run), () => newState(run, { target: 'main', repo: null, now: '2026-01-01T00:00:00Z' }));
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'orchestra'), `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`, { mode: 0o755 });
  const wt = path.join(home, 'wt');
  mkdirSync(path.join(wt, '.orchestra'), { recursive: true });
  writeFileSync(path.join(wt, '.orchestra', 'subagent-model-guard.sh'), SUBAGENT_MODEL_GUARD_SCRIPT, { mode: 0o755 });
  writeFileSync(path.join(wt, '.orchestra', 'subagent-model'), subagentModelSentinel('claude-sonnet-5-5'));
  const hook = (who: string, run: string, model: string) => {
    const env: Record<string, string> = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ORCHESTRA_HOME: home, HOME: home, ORCHESTRA_WORKTREE: wt, ORCHESTRA_WS_ID: who, ORCHESTRA_RUN_ID: run, ORCHESTRA_SOCK: path.join(home, 'no-app.sock') };
    for (const k of ['ORCHESTRA_SESSION_KEY', 'ORCHESTRA_WS_ID_IDENTITY', 'ORCHESTRA_COORDINATOR_GENERATION']) delete env[k];
    const r = spawnSync('bash', ['-c', HOOK_SUBAGENT_MODEL_CMD], { input: JSON.stringify({ tool_name: 'Agent', tool_input: { description: 'pre-review', prompt: 'p', model } }), encoding: 'utf8', env, cwd: home, timeout: 30_000 });
    return { code: r.status, stderr: r.stderr };
  };
  return { home, hook };
}

test('#728 built CLI: a loop member\'s hook denies the opus subagent (exit 2) and the typed event is in the LOOP run\'s journal, with the member as actor', needsBuild, (t) => {
  const { home, hook } = world(t);
  const r = hook(A, LOOP, 'opus');
  assert.equal(r.code, 2, r.stderr);
  const ev = readEvents(eventsFile(home, LOOP)).events.filter((e) => e.kind === 'subagent-model-refused');
  assert.equal(ev.length, 1, JSON.stringify(readEvents(eventsFile(home, LOOP)).events));
  assert.deepEqual({ actor: ev[0].actor, asked: ev[0].asked, allowed: ev[0].allowed }, { actor: A, asked: 'opus', allowed: 'claude-sonnet-5-5' });
  assert.equal(hook(A, LOOP, 'claude-sonnet-5-5').code, 0, 'its own model passes');
  assert.equal(readEvents(eventsFile(home, LOOP)).events.filter((e) => e.kind === 'subagent-model-refused').length, 1, 'and journals nothing');
});

test('#728 built CLI: the verb writes nothing for a member of a coordinator-led run (not the loop) — the hook is never installed there; the verb is still safe to call', needsBuild, (t) => {
  const { home, hook } = world(t);
  hook(W1, OPS, 'opus');
  assert.deepEqual(readEvents(eventsFile(home, OPS)).events, []);
});
