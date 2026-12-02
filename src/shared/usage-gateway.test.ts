import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canAutoFlushQueue, parseUsageHeaders, usageLimitedUntil } from './accounts.ts';
import { memberVerdict } from './pause-auto.ts';
import { gatewayText, gatingWindows, isGatewayBaseUrl, probeStatus, readUsageProbe } from './usage-gateway.ts';

// #766 — behind a gateway a served call never reads as "limit reached". Header sets RECORDED 2026-12-02 (haiku, max_tokens 1, through the Dario gateway); the real gateway is never called.
const GATEWAY = 'https://dario.example.test';
const NOW = Date.parse('2026-12-02T12:00:00Z');
const DARIO_200: Record<string, string> = {
  'anthropic-ratelimit-unified-status': 'rejected',
  'anthropic-ratelimit-unified-7d-utilization': '1.0',
  'anthropic-ratelimit-unified-7d-reset': String(Math.floor(NOW / 1000) + 4 * 86400),
  'anthropic-ratelimit-unified-representative-claim': 'seven_day',
  'x-dario-account': 'gcn-01',
  'x-dario-routing': 'paid',
};
const from = (h: Record<string, string>) => (n: string) => h[n] ?? null;
const gatingOf = (status: number, h: Record<string, string>, baseUrl?: string) => {
  const r = readUsageProbe(status, from(h), baseUrl, NOW);
  assert.ok(r);
  return { r, st: probeStatus('pool', r, NOW), windows: gatingWindows(probeStatus('pool', r, NOW)) };
};

// ---- the premise: the recorded set DOES gate through the old path ------------------------------------------------------------
test('control: the raw header parse of the recorded 200 reads as limited (the #766 bug)', () => {
  const data = parseUsageHeaders(from(DARIO_200));
  assert.ok(data);
  assert.notEqual(usageLimitedUntil(data, NOW), null);
});

// ---- rule 1: an HTTP 2xx never gates ---------------------------------------------------------------------------------------
test('R1: a 200 carrying rejected / 100% unified headers does not gate — gateway or direct', () => {
  for (const base of [GATEWAY, undefined, 'https://api.anthropic.com']) {
    const { r, windows } = gatingOf(200, DARIO_200, base);
    assert.equal(r.served, true, String(base));
    assert.ok(windows, String(base));
    assert.equal(usageLimitedUntil(windows, NOW), null, String(base));
  }
});

test('R1: a served reading is CONCLUSIVE — the queue flushes and a limit-stopped member resumes on it', () => {
  const { st, windows } = gatingOf(200, DARIO_200, GATEWAY);
  assert.equal(canAutoFlushQueue(NOW - 1000, { fetchedAt: st.fetchedAt, data: windows }, NOW + 1), true);
  const v = memberVerdict({ blockedAt: NOW - 1000, accountChangedAt: null, resetsAtMs: NOW + 86400_000, reading: { fetchedAt: st.fetchedAt, data: windows }, now: NOW + 1 });
  assert.deepEqual(v, { ok: true, via: 'quota' });
});

test('R1: a direct 200 at 100% keeps its honest bars but is not a gate', () => {
  const { st, windows } = gatingOf(200, DARIO_200, undefined);
  assert.equal(st.data?.sevenDay.utilization, 100);
  assert.equal(usageLimitedUntil(windows!, NOW), null);
});

// ---- rule 2: a custom base URL shows no upstream bars ------------------------------------------------------------------------
test('R2: a custom base URL hides the subscription bars and names the route', () => {
  const { st } = gatingOf(200, DARIO_200, GATEWAY);
  assert.equal(st.data, null);
  assert.equal(st.ok, true);
  assert.deepEqual(st.gateway, { account: 'gcn-01', routing: 'paid' });
  assert.equal(gatewayText(st), 'via gateway · gcn-01 · paid');
});

test('R2: a gateway that sends no routing headers is still « via gateway »; header values are sanitised', () => {
  const { st } = gatingOf(200, { 'anthropic-ratelimit-unified-7d-utilization': '1.0' }, GATEWAY);
  assert.deepEqual(st.gateway, { account: null, routing: null });
  assert.equal(gatewayText(st), 'via gateway');
  const dirty = gatingOf(200, { 'x-dario-account': ' gcn\n-01\u0000 ', 'x-dario-routing': 'x'.repeat(500) }, GATEWAY).st;
  assert.equal(dirty.gateway?.account, 'gcn-01');
  assert.equal(dirty.gateway?.routing?.length, 64);
});

test('R2: only api.anthropic.com is direct — the OAuth-free direct key account keeps its bars', () => {
  assert.equal(isGatewayBaseUrl(undefined), false);
  assert.equal(isGatewayBaseUrl('  '), false);
  assert.equal(isGatewayBaseUrl('https://api.anthropic.com/'), false);
  assert.equal(isGatewayBaseUrl('https://API.Anthropic.com'), false);
  assert.equal(isGatewayBaseUrl(GATEWAY), true);
  assert.equal(isGatewayBaseUrl('http://localhost:3456'), true);
  assert.equal(isGatewayBaseUrl('not a url'), true);
  const direct = gatingOf(200, { 'anthropic-ratelimit-unified-5h-utilization': '0.4', 'anthropic-ratelimit-unified-7d-utilization': '0.2' }, undefined);
  assert.equal(direct.st.data?.fiveHour.utilization, 40);
  assert.equal(direct.st.gateway, undefined);
});

// ---- rule 3: only a real refusal gates --------------------------------------------------------------------------------------
test('R3: a direct 429 with rejected headers still gates (unchanged)', () => {
  const { st, windows } = gatingOf(429, DARIO_200, undefined);
  assert.equal(st.served, undefined);
  assert.notEqual(usageLimitedUntil(windows!, NOW), null);
});

test('R3: a gateway 429 gates, with no bars; its reset comes from the headers when present', () => {
  const { st, windows } = gatingOf(429, { 'x-dario-account': 'gcn-01', 'retry-after': '3600' }, GATEWAY);
  assert.equal(st.data, null);
  assert.equal(st.served, undefined);
  assert.equal(usageLimitedUntil(windows!, NOW), NOW + 3600_000);
  assert.equal(gatewayText(st), 'via gateway · gcn-01 — refused (429)');
  const unknown = gatingOf(429, {}, GATEWAY).windows!;
  assert.equal(usageLimitedUntil(unknown, NOW), NOW); // limited, reset unknown, re-check on fresh data
});

test('R3: a gateway 5xx / 401 is an error for the caller (null), neither served nor a gate', () => {
  for (const s of [401, 500, 503]) assert.equal(readUsageProbe(s, from(DARIO_200), GATEWAY, NOW), null);
});

test('gatingWindows: no status → null; an error status without windows → null (queue stays manual)', () => {
  assert.equal(gatingWindows(null), null);
  assert.equal(gatingWindows({ data: null }), null);
});
