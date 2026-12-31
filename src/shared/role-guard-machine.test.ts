// ADR 0021: `orchestra --machine` reaches another computer as the human — denied to every fleet role but the coordinator. Runs the INSTALLED script.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HOOK_ROLE_GUARD_CMD, ROLE_GUARD_SCRIPT, ROLE_SENTINEL_FILE } from './role-guard.ts';
import { mkHomeScratch } from './home-scratch.ts';

const root = mkHomeScratch('rg-machine-');
after(() => fs.rmSync(root, { recursive: true, force: true }));

function guard(role: string): (command: string) => number | null {
  const wt = path.join(root, '.orchestra', 'worktrees', `rg-${role}`);
  fs.mkdirSync(path.join(wt, '.orchestra'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.orchestra', 'role-guard.sh'), ROLE_GUARD_SCRIPT, { mode: 0o755 });
  fs.writeFileSync(path.join(wt, '.orchestra', ROLE_SENTINEL_FILE), role);
  return (command) =>
    spawnSync('bash', ['-c', HOOK_ROLE_GUARD_CMD], {
      input: JSON.stringify({ cwd: wt, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }),
      env: { PATH: process.env.PATH, HOME: root, ORCHESTRA_WS_ID: 'ws-1', ORCHESTRA_WORKTREE: wt },
      encoding: 'utf8',
    }).status;
}

const DENIED = [
  'orchestra --machine vps workspace delete w1',
  'orchestra --machine=vps workspace archive w1',
  'orchestra --machine vps fanout deliver --pr 1',
  'orchestra --machine vps fanout state set --status merged',
  'orchestra workspace --machine vps delete w1',
  'orchestra workspace delete w1 --machine vps',
  'orchestra run pause --machine vps',
  'orchestra "--machine" vps repo list',
  'orchestra --machine "vps" repo list',
  'cd x && orchestra --machine vps hostd stop',
  'orchestra machine update vps',
  'orchestra machine update vps --to 0.5.1',
  'ssh other "orchestra --machine vps repo list"',
];
/** Never a call to another machine: every role may type these (the first two are orchestra's own). */
const MENTIONS = ['orchestra bus send --type status --to x "--machine after the verb was ignored"', 'orchestra bus check'];
const OTHER_TOOLS = ['grep -rn -- --machine src/', 'echo "orchestra --machine vps workspace delete w1"'];

test('every role but the coordinator is denied --machine, wherever it stands; a text that mentions it passes', () => {
  for (const role of ['implementer', 'verifier', 'reviewer', 'explorer', 'scribe', 'acceptor']) {
    const run = guard(role);
    for (const c of DENIED) assert.equal(run(c), 2, `${role}: ${c}`);
    for (const c of MENTIONS) assert.equal(run(c), 0, `${role}: ${c}`);
  }
  const worker = guard('implementer');
  for (const c of OTHER_TOOLS) assert.equal(worker(c), 0, c);
  const lead = guard('coordinator');
  for (const c of ['orchestra --machine vps workspace spawn --no-agent --name boucle-x --run-command x', 'orchestra repo list --machine vps']) assert.equal(lead(c), 0, c);
});
