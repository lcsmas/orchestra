import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAttachServer, type AttachServer } from './hostd-server.ts';
import { attachHostdClient, type HostdClient } from './hostd-client.ts';
import { bindHostRequestHandlers, reverseClientSeam, reverseServerSeams } from './hostd-reverse-wiring.ts';
import { clientAttached, ClientCallError, onClientLinkChange, requestClient } from './hostd-reverse-call.ts';
import { clientHandshake, serverHandshake } from './hostd-handshake-wiring.ts';
import { FRONTEND_ONLY_API_METHODS } from '../shared/host-api-split.ts';

// #457 open point from #843: the daemon's reverse calls ride the attach socket — a request reaches the attached app's handler and its reply (or error) comes back; detach / no client fail named.
const tmp = fs.mkdtempSync(path.join(os.homedir(), '.cache', 'rev-wiring-'));
const open: Array<{ close: () => unknown }> = [];
test.after(async () => {
  for (const o of open) await Promise.resolve(o.close()).catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});
let n = 0;
const daemon = async (wired = true): Promise<AttachServer> => {
  const s = await createAttachServer({
    socketPath: path.join(tmp, `r${n++}.sock`),
    methods: new Map(),
    hostVersion: 'd',
    subscribe: () => () => {},
    answerHello: serverHandshake('d', 1),
    ...(wired ? reverseServerSeams() : {}),
  });
  open.push(s);
  return s;
};
const app = async (s: AttachServer, pid?: number): Promise<HostdClient> => {
  const c = await attachHostdClient({ socketPath: s.socketPath, retryMinMs: 20, ...clientHandshake('a', pid), onUnknownFrame: reverseClientSeam() });
  open.push(c);
  return c;
};
const until = async (f: () => boolean, ms = 3000) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('must-FAIL arm (first: the link registry is module state) — without the daemon-side seams a reply frame is never delivered: the call times out', async () => {
  bindHostRequestHandlers({ 'browser.echo': (p) => p });
  const s = await daemon(false);
  await app(s);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(clientAttached(), false, 'no link was registered');
  await assert.rejects(requestClient('browser.echo', 1, { timeoutMs: 200 }), (e: unknown) => e instanceof ClientCallError && e.code === 'no-client');
});

test('a daemon request reaches the app\'s handler and the reply comes back; a handler error comes back as client-error; an unbound method is answered, never silent', async () => {
  bindHostRequestHandlers({ 'browser.echo': (p) => ({ got: p }), 'browser.boom': () => { throw new Error('panel gone'); } });
  assert.equal(clientAttached(), false, 'control: nobody attached yet');
  const s = await daemon();
  await app(s);
  await until(clientAttached);
  assert.deepEqual(await requestClient('browser.echo', { a: 1 }, { timeoutMs: 2000 }), { got: { a: 1 } });
  await assert.rejects(requestClient('browser.boom', null, { timeoutMs: 2000 }), (e: unknown) => e instanceof ClientCallError && e.code === 'client-error' && /panel gone/.test(e.message));
  await assert.rejects(requestClient('browser.nope', null, { timeoutMs: 2000 }), (e: unknown) => e instanceof ClientCallError && /no handler for browser.nope/.test(e.message));
});

test('the app going away detaches the link (calls fail, « open Orchestra » when nobody is attached); a reconnecting app (same pid) is not refused and the link is back', async () => {
  bindHostRequestHandlers({ 'browser.echo': (p) => p });
  const s = await daemon();
  const seen: boolean[] = [];
  const off = onClientLinkChange((a) => seen.push(a));
  const c = await app(s);
  await until(clientAttached);
  c.close();
  await until(() => !clientAttached());
  await assert.rejects(requestClient('browser.echo', 1, { timeoutMs: 500 }), (e: unknown) => e instanceof ClientCallError && e.code === 'no-client' && /open Orchestra/.test(e.message));
  // same app again (its pid): attaches, the link returns
  await app(s);
  await until(clientAttached);
  assert.equal(await requestClient('browser.echo', 7, { timeoutMs: 2000 }), 7);
  off();
  assert.deepEqual(seen.slice(0, 3), [true, false, true]);
});

test('browser* stay frontend-only (never forwarded as host methods)', () => {
  const browser = FRONTEND_ONLY_API_METHODS.filter((m) => m.startsWith('browser'));
  assert.ok(browser.length >= 17, `${browser.length} browser* members stay in the app`);
});

test('wired: the daemon\'s attach server takes reverseServerSeams, the app\'s client takes reverseClientSeam', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const host = fs.readFileSync(path.join(root, 'src/main/hostd-host.ts'), 'utf8');
  assert.match(host, /reverseServerSeams\(\)/);
  assert.match(host, /\.\.\.reverse,/);
  assert.match(fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8'), /onUnknownFrame: reverseClientSeam\(\)/);
});
