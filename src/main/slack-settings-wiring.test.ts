// Bot slack (#817): the Settings state + last demande are wired to the host's own view, and nothing token-shaped reaches them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string): string => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const code = (rel: string): string => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/.*$/gm, '');

test('the host records every owner demande by default and serves it in the Settings view', () => {
  const host = code('src/main/slack-host.ts');
  assert.match(host, /let slackRequestListener: \(\(at: number\) => void\) \| null = \(at\) => recordLastSlackRequestIn\(slackDir\(\), at\);/);
  assert.match(host, /onSlackRequest: \(at\) => slackRequestListener\?\.\(at\)/);
  assert.match(host, /lastDemandeAt: readLastSlackRequestIn\(slackDir\(\)\)/);
  assert.match(code('src/shared/slack-bot.ts'), /lastDemandeAt: number \| null;/);
});

test('the Settings dialog shows state + reason (slackStatusCopy) and the last demande, from the polled view; no token ever read back', () => {
  const tsx = code('src/renderer/components/SlackBotSettings.tsx');
  assert.match(tsx, /slackStatusCopy\(view, now\)/);
  for (const marker of ['data-sb-health', 'data-sb-last-request']) assert.ok(tsx.includes(marker), marker);
  assert.match(tsx, /stale = failures >= 3;/); // a dead IPC must not leave a frozen « Connected »
  assert.doesNotMatch(code('src/shared/slack-state.ts'), /token/i);
});

test('a tokenless enabled instance is never started: the host stops the child and reports why', () => {
  const host = code('src/main/slack-host.ts');
  // #844: « stored » is not « usable » — the verdict reads the decrypted tokens (a locked keyring ⇒ the same reason), and it is the one that stops the child
  assert.match(host, /const verdict = slackTokenVerdict\(\{ stored, usable: \{ bot: !!dec\.bot, app: !!dec\.app \} \}\);\s*if \(!verdict\.ok\) \{\s*stopChild\(\);\s*lastReason = verdict\.reason;/);
  assert.match(code('src/shared/host-sidecars.ts'), /export const SLACK_TOKENS_MISSING = 'jetons Slack manquants';/);
  assert.match(host, /if \(!s\.enabled\) \{\s*stopChild\(\);/);
});
