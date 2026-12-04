// #788 rule 4 through the verb: `orchestra fanout audit <run>` reads loop.json's `ended` (the members the host released, with their transcript directories) and prints the tokens and turns of each AFTER the release — 0 when the release held.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAudit } from './fanout-audit.ts';
import { parseScenario, runDummyLoop } from '../shared/fanout-loop-dummy.ts';
import { readLoopState, updateLoopState, withLoop } from '../shared/fanout-loop-side.ts';
import type { FanoutDeps } from './fanout-state.ts';

const mkHome = (t: { after: (fn: () => void) => void }): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-audit-end-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const depsOf = (home: string): FanoutDeps => ({ env: { ORCHESTRA_HOME: home }, cwd: home, runner: () => ({ code: 1, stdout: '', stderr: 'offline' }), now: () => '2026-12-04T10:00:00.000Z', readStdin: () => '', identity: { source: 'host', runId: 'r1', generation: null } } as never);
const row = (o: Record<string, unknown>): string => JSON.stringify(o);

test('the audit prints the after-end tokens and turns of each released member: 0 when it stayed stopped, the exact count when a turn ran after the end; a member with no readable transcript is UNMEASURED', async (t) => {
  const home = mkHome(t);
  const run = 'run-after-end';
  await runDummyLoop({ home, scenario: parseScenario({ version: 1, run, repo: { tickets: [{ id: 'T1', dependsOn: [], spec: 'spec/T1.md' }] } }), options: { stallMs: 60 * 60_000, maxPasses: 1500 } });
  const ended = readLoopState(home, run)!.loop.ended!;
  assert.ok(ended.members.length >= 2);
  const dirA = path.join(home, 'transcripts-a'); const dirB = path.join(home, 'transcripts-b');
  fs.mkdirSync(dirA); fs.mkdirSync(dirB);
  const before = [row({ type: 'user', timestamp: '2020-01-01T00:00:00.000Z', message: { content: 'work' } }), row({ type: 'assistant', timestamp: '2020-01-01T00:00:05.000Z', message: { id: 'a1', usage: { input_tokens: 5, output_tokens: 5 } } })].join('\n');
  fs.writeFileSync(path.join(dirA, 's.jsonl'), before);
  const members = ended.members.map((m, i) => ({ ...m, dir: i === 0 ? dirA : i === 1 ? dirB : null }));
  updateLoopState(home, run, (cur) => withLoop(cur!, { ...cur!.loop, ended: { ...ended, members } }));
  // the release held: 0 / 0, the other members unmeasured (never read as 0)
  let j = JSON.parse(runAudit([run, '--json'], depsOf(home)).stdout).summary;
  assert.deepEqual([j.afterEnd.tokens, j.afterEnd.turns], [0, 0]);
  assert.deepEqual(j.afterEnd.byMember[members[0].ws], { tokens: 0, turns: 0 });
  assert.ok(j.afterEnd.unmeasured.includes(members[1].ws), 'an empty transcript directory is unmeasured, never 0');
  // v413: the member answers the host's wake every 5 min after the end
  const after = [row({ type: 'user', timestamp: '2999-01-01T00:00:00.000Z', message: { content: 'lot pending — run the check command(s) below' } }), row({ type: 'assistant', timestamp: '2999-01-01T00:00:09.000Z', message: { id: 'a2', usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 5_000 } } })].join('\n');
  fs.writeFileSync(path.join(dirA, 's2.jsonl'), after);
  j = JSON.parse(runAudit([run, '--json'], depsOf(home)).stdout).summary;
  assert.deepEqual([j.afterEnd.tokens, j.afterEnd.turns], [5_005, 1]);
  const text = runAudit([run], depsOf(home)).stdout;
  assert.match(text, /after the end 5005 token\(s\), 1 turn\(s\) of \d+ member\(s\) after /);
  assert.match(text, new RegExp(`${members[0].ws}: 5005 token\\(s\\), 1 turn\\(s\\)`));
  assert.match(text, /release\s+\d+ of \d+ member\(s\) stopped at the exit\n/);
});
