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

test('#766 pt 2: the pool is read from GET /accounts with the account key, only for a gateway reading, and attached to the status', () => {
  const src = code('src/main/account-usage.ts');
  assert.match(src, /fetchDarioJson\(apiKey, baseUrl, '\/accounts', signal\)/);
  assert.match(src, /fetchDarioJson\(apiKey, baseUrl, '\/analytics\/ledger', signal\)/);
  assert.match(src, /if \(people\) return \{ \.\.\.pool, users: people, usersDays: LEDGER_USER_DAYS \};/);
  assert.match(src, /users: readDarioUsers\(await fetchDarioJson\(apiKey, baseUrl, '\/analytics', signal\)\)/);
  assert.match(src, /headers: \{ 'x-api-key': apiKey/);
  assert.match(src, /reading\.gateway \? await fetchDarioPool\(apiKey, baseUrl, reading\.gateway\.routing, ctrl\.signal\) : null/);
  assert.match(src, /return pool \? \{ \.\.\.status, pool \} : status;/);
});

test('#766 pt 2: the strip shows the pool\'s best seat, and the panel row its bars', () => {
  const bars = code('src/renderer/components/UsageBars.tsx');
  assert.match(bars, /else if \(perAccountStatus\?\.pool\?\.best\) \{/);
  assert.match(bars, /row\.state\.kind === 'gateway' && row\.state\.pool\?\.seatList \? \(\s*<PoolBreakdown pool=\{row\.state\.pool\} \/>/);
  assert.match(bars, /row\.state\.kind === 'gateway' && row\.state\.pool\?\.best/);
});
