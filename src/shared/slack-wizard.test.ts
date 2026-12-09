import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');
const WIZARD = path.join(ROOT, 'scripts/slack-bot-wizard.sh');
const BOT = 'xoxb-1234567890-abcdefghijk';
const APP = 'xapp-1-A0123456789-0123456789-abcdef0123';

function run(lines: string[]) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-wizard-'));
  const r = spawnSync('bash', [WIZARD], { cwd, input: lines.join('\n') + '\n', encoding: 'utf8', env: { ...process.env, SLACK_WIZARD_DRY: '1', TERM: 'dumb' } });
  return { ...r, cwd };
}

test('wizard walks create → install → invite → tokens → user id, re-asks a wrongly shaped value, and persists nothing', () => {
  // banner, s1 pause, s2 pause, s3 token (wrong then right), s4 token (the bot token pasted by mistake, then right), s5 pause, s6 id (wrong then right)
  const { status, stdout, stderr, cwd } = run(['', '', '', 'xapp-wrong', BOT, BOT, APP, '', '@lucas', 'U012ABCDEF']);
  assert.equal(status, 0, stderr);
  const order = ['Create the Slack app from the manifest', 'Install it and copy the bot token', 'Create the app-level token', 'Invite the bot to a channel', 'Your Slack user id'];
  let at = -1;
  for (const stage of order) {
    const i = stdout.indexOf(stage);
    assert.ok(i > at, `stage "${stage}" missing or out of order`);
    at = i;
  }
  assert.match(stdout, /Stage 6\/6/);
  assert.match(stdout, /api\.slack\.com\/apps/);
  assert.match(stdout, /not a bot token/);
  assert.match(stdout, /not an app-level token/);
  assert.match(stdout, /not a Slack member id/);
  assert.equal((stdout.match(/looks right/g) ?? []).length, 3);
  assert.match(stdout, /U012ABCDEF/); // the id is shown back for the paste into Settings
  assert.ok(!stdout.includes(BOT) && !stdout.includes(APP) && !stderr.includes(BOT), 'a token is never echoed');
  assert.deepEqual(fs.readdirSync(cwd), [], 'nothing written beside the run');
});

test('wizard mentions connections:write and the manifest it points at exists', () => {
  const text = fs.readFileSync(WIZARD, 'utf8');
  assert.match(text, /connections:write/);
  assert.match(text, /docs\/slack\/app-manifest\.json/);
  assert.ok(fs.existsSync(path.join(ROOT, 'docs/slack/app-manifest.json')));
  assert.ok(fs.statSync(WIZARD).mode & 0o111, 'executable');
});
