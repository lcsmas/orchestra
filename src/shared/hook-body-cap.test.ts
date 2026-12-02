// #774 rule 1 (measured: v410 OFF-2) — `/fanoutAcceptance` was capped at 4096 bytes, so every order over ~4 KB of JSON (a CONNECT with its references) got a 413 `payload too large` and fell back to the bus.
// This sends an ORDER_TEXT_MAX order through a REAL http route that reads its body under `hookBodyCap(route)` — the cap src/main/hooks-server.ts applies (asserted below) — into the real `dispatchFanoutAcceptance`.
// MUTANT B1: `/fanoutAcceptance` back to the small cap → the 20 000-char order is a 413 and this test goes RED.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { hookBodyCap, LARGE_BODY_MAX, SMALL_BODY_MAX } from './hook-body-cap.ts';
import { dispatchFanoutAcceptance, ORDER_TEXT_MAX, type AcceptanceHostDeps } from './fanout-acceptance-host.ts';
import { applyTicketPatch, newState, stateFile, updateState } from './fanout-state.ts';

const made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

async function post(route: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'hook-cap-'));
  made.push(home);
  updateState(stateFile(home, 'run1'), () => applyTicketPatch(newState('run1', { target: 'main', repo: null, now: '2026-01-01T00:00:00.000Z' }), 'T1', { implementer: 'ws-impl' }, '2026-01-01T00:00:00.000Z'));
  const got: string[] = [];
  const deps = { home, now: () => '2026-01-01T00:00:00.000Z', isWorkspace: () => true, isLive: () => true, vouches: (id: string, key?: string) => id === 'run1' && key === 'k', deliverOrder: async (_id: string, text: string) => { got.push(text); return 'sent' as const; }, repoPath: () => undefined, spawn: async () => ({ ok: false }), post: () => undefined } as unknown as AcceptanceHostDeps;
  // the same read-under-cap shape as hooks-server.ts: over the cap → 413, else JSON → the dispatcher
  const server = http.createServer((req, res) => {
    const maxBytes = hookBodyCap(req.url ?? '/');
    let buf = ''; let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (c) => { if (tooLarge) return; buf += c; if (buf.length > maxBytes) tooLarge = true; });
    req.on('end', () => { void (async () => {
      const send = (code: number, o: unknown): void => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (tooLarge) return send(413, { ok: false, error: 'payload too large' });
      send(200, await dispatchFanoutAcceptance(JSON.parse(buf) as Record<string, unknown>, deps));
    })(); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = (server.address() as { port: number }).port;
    const r = await fetch(`http://127.0.0.1:${port}${route}`, { method: 'POST', body: JSON.stringify(body) });
    const json = (await r.json()) as Record<string, unknown>;
    return { status: r.status, json: { ...json, got: got.length } };
  } finally { server.close(); }
}

test('a 20 000-character order reaches the host through /fanoutAcceptance (was a 413 at 4096 bytes)', async () => {
  const text = 'CONNECT T1 ' + 'x'.repeat(ORDER_TEXT_MAX - 11);
  assert.equal(text.length, ORDER_TEXT_MAX);
  const r = await post('/fanoutAcceptance', { op: 'order', run: 'run1', from: 'run1', key: 'k', ids: ['ws-impl'], text });
  assert.equal(r.status, 200);
  assert.deepEqual({ ok: r.json.ok, delivered: r.json.delivered, got: r.json.got }, { ok: true, delivered: { 'ws-impl': 'sent' }, got: 1 });
});

test('positive control: the same body on a small-cap route is still a 413, so the 200 above is the cap, not a server that reads anything', async () => {
  const r = await post('/activity', { op: 'order', text: 'x'.repeat(ORDER_TEXT_MAX) });
  assert.equal(r.status, 413);
  assert.equal(r.json.error, 'payload too large');
});

test('the cap table: the prompt routes and /fanoutAcceptance are large, every other route stays small; hooks-server applies it', () => {
  for (const route of ['/spawn', '/message', '/handoff', '/fanoutAcceptance']) assert.equal(hookBodyCap(route), LARGE_BODY_MAX, route);
  for (const route of ['/activity', '/rename', '/peers', '/noagent/start']) assert.equal(hookBodyCap(route), SMALL_BODY_MAX, route);
  assert.ok(LARGE_BODY_MAX > ORDER_TEXT_MAX * 6, 'room for ORDER_TEXT_MAX characters even fully JSON-escaped');
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'main', 'hooks-server.ts'), 'utf8');
  assert.match(src, /const maxBytes = hookBodyCap\(route\);/);
  assert.doesNotMatch(src, /\? 1_048_576 : 4096/);
});
