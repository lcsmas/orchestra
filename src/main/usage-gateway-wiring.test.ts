import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// #766 — the seams the pure rules (src/shared/usage-gateway.test.ts) cannot reach: the probe goes through readUsageProbe, and every gate reads `gatingWindows`, never `status.data`.
// Structural source guards over comment-stripped code (the Electron-bound modules cannot be imported under `node --test`).
const code = (rel: string): string =>
  fs.readFileSync(path.join(process.cwd(), rel), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('the API-key probe reads the headers through readUsageProbe with the account base URL — not parseUsageHeaders', () => {
  const src = code('src/main/account-usage.ts');
  assert.match(src, /readUsageProbe\(res\.status, \(name\) => res\.headers\.get\(name\), baseUrl, fetchedAt\)/);
  assert.doesNotMatch(src, /parseUsageHeaders/);
});

test('the main-side gate reading (queue flush, #74 resume, fleet-Pause auto) is gatingWindows(status), not status.data', () => {
  const src = code('src/main/usage-reading.ts');
  assert.match(src, /data: gatingWindows\(status\)/);
  assert.doesNotMatch(src, /data: status\.data/);
});

test('the banner gates on gatingWindows of the account status, not its raw data', () => {
  const src = code('src/renderer/components/PromptQueueBanner.tsx');
  assert.match(src, /gatingWindows\(accountUsage\[accountId\]\)/);
  assert.doesNotMatch(src, /accountUsage\[accountId\]\?\.data/);
});

test('the three bar surfaces branch on `gateway` before reading data', () => {
  assert.match(code('src/renderer/components/AccountBadge.tsx'), /if \(usage\.gateway\) \{/);
  assert.match(code('src/renderer/components/UsageBars.tsx'), /else if \(u\.gateway\) \{/);
  assert.match(code('src/renderer/components/ResourcesView.tsx'), /gateway: u\?\.gateway \? gatewayText\(u\) : null/);
});
