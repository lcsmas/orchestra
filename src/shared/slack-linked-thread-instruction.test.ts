import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { slackLinkedThreadInstructionScript, SLACK_LINKED_THREAD_ENV, SLACK_LINKED_THREAD_INSTRUCTION, REPLY_COMMAND_NOTE } from './slack-linked-thread-instruction.ts';

const run = (env: Record<string, string>) => spawnSync('bash', ['-c', slackLinkedThreadInstructionScript()], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env }, encoding: 'utf8' });

test('#850 the SessionStart script prints the rule for a fil lié workspace and NOTHING for any other', () => {
  const on = run({ [SLACK_LINKED_THREAD_ENV]: '1' });
  assert.equal(on.status, 0);
  assert.equal(on.stdout.trim(), SLACK_LINKED_THREAD_INSTRUCTION);
  assert.match(on.stdout, /orchestra slack reply "<text>"/);
  assert.match(on.stdout, /unless you run `orchestra slack reply "<text>"`/);
  assert.match(on.stdout, /nothing you write reaches Slack/);
  for (const env of [{}, { [SLACK_LINKED_THREAD_ENV]: '' }, { [SLACK_LINKED_THREAD_ENV]: '0' }]) assert.equal(run(env).stdout, '', 'no notice outside a fil lié workspace');
  assert.ok(SLACK_LINKED_THREAD_INSTRUCTION.length < 600, 'it is re-billed at every session start');
  assert.ok(SLACK_LINKED_THREAD_INSTRUCTION.includes(REPLY_COMMAND_NOTE));
});

test('#850 wiring: only a fil lié workspace carries the env; the hook is installed at SessionStart; the demande prompt shares the one text', () => {
  const sdk = fs.readFileSync(new URL('../main/agent-sdk.ts', import.meta.url), 'utf8');
  assert.match(sdk, /delete env\[SLACK_LINKED_THREAD_ENV\];\s*\n\s*if \(ws\.slackFilLie \|\| linkedThreadKeyOfWorkspace\(ws\.id\)\) env\[SLACK_LINKED_THREAD_ENV\] = '1';/);
  const wsrc = fs.readFileSync(new URL('../main/workspaces.ts', import.meta.url), 'utf8');
  assert.match(wsrc, /upsertHookCommand\(sessionStartList, HOOK_SLACK_LINKED_THREAD_CMD\);/);
  assert.match(wsrc, /w\('slack-fil-lie-instruction\.sh', SLACK_LINKED_THREAD_INSTRUCTION_SCRIPT\)/);
  assert.match(wsrc, /\n\s+SLACK_LINKED_THREAD_INSTRUCTION_SCRIPT,\n/, 'in the hook-bundle hash');
  const host = fs.readFileSync(new URL('../main/slack-host.ts', import.meta.url), 'utf8');
  assert.match(host, /slackFilLie: true/, 'the spawn of a Slack demande marks the workspace before its first session starts');
  const prompt = fs.readFileSync(new URL('./slack-thread-prompt.ts', import.meta.url), 'utf8');
  assert.match(prompt, /import \{ REPLY_COMMAND_NOTE \} from '\.\/slack-linked-thread-instruction\.ts'/);
});
