// #462 (B7) criterion 2 — « the app with no daemon starts the daemon (the #460 helper) or shows a one-line prompt instead of hosting, and the first attach shows the fleet live ».
// Production ports (pointer file + real unix socket probe); the daemon is a real listener started by the helper, the attach reads its answer off the socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { bootAppAsClient, type FleetView } from './app-client-boot.ts';
import { createAppClientPorts } from './app-client-ports.ts';

function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b7-boot-'));
  const sock = path.join(dir, 'host.sock');
  const pointer = path.join(dir, 'sock');
  const servers: net.Server[] = [];
  const daemon = (fleet: FleetView) => new Promise<void>((resolve) => {
    const s = net.createServer((c) => { c.on('data', () => c.end(JSON.stringify(fleet) + '\n')); });
    servers.push(s);
    s.listen(sock, () => { fs.writeFileSync(pointer, sock); resolve(); });
  });
  const attach = () => new Promise<FleetView>((resolve, reject) => {
    const c = net.connect(sock);
    let buf = '';
    c.on('connect', () => c.write('attach\n'));
    c.on('data', (d) => { buf += d; });
    c.on('end', () => resolve(JSON.parse(buf)));
    c.on('error', reject);
  });
  return { pointer, sock, daemon, attach, close: () => { for (const s of servers) s.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('criterion 2a: no daemon answers → the helper starts it, the app attaches and the first attach shows the fleet live', async () => {
  const w = world();
  let helperCalls = 0;
  const ports = createAppClientPorts({
    pointer: w.pointer,
    attach: w.attach,
    startHelper: async () => { helperCalls++; setTimeout(() => void w.daemon({ live: true, workspaces: 7, hostPid: 4242 }), 120); return { ok: true }; },
  });
  const out = await bootAppAsClient(ports, { pollMs: 20, waitMs: 5000 });
  w.close();
  assert.equal(helperCalls, 1);
  assert.equal(out.kind, 'attached');
  if (out.kind === 'attached') { assert.equal(out.startedDaemon, true); assert.deepEqual(out.fleet, { live: true, workspaces: 7, hostPid: 4242 }); }
});

test('criterion 2b: a daemon already answering is attached to, the helper is never called', async () => {
  const w = world();
  await w.daemon({ live: true, workspaces: 3 });
  let helperCalls = 0;
  const out = await bootAppAsClient(createAppClientPorts({ pointer: w.pointer, attach: w.attach, startHelper: async () => { helperCalls++; return { ok: true }; } }));
  w.close();
  assert.equal(helperCalls, 0);
  assert.equal(out.kind === 'attached' && out.startedDaemon, false);
});

test('criterion 2c: no daemon and the helper refuses → ONE line naming the command, no host is started in the app', async () => {
  const w = world();
  const out = await bootAppAsClient(createAppClientPorts({ pointer: w.pointer, attach: w.attach, startHelper: async () => ({ ok: false, detail: 'Unit orchestra-hostd.service not found.' }) }));
  w.close();
  assert.equal(out.kind, 'prompt');
  if (out.kind === 'prompt') {
    assert.ok(!out.line.includes('\n'), 'one line');
    assert.match(out.line, /not found/);
    assert.match(out.line, /systemctl --user start orchestra-hostd\.service/);
  }
  assert.equal(fs.existsSync(w.sock), false, 'the app bound nothing itself');
});

test('criterion 2d: the helper says ok but nothing ever answers → the prompt, after the wait', async () => {
  const w = world();
  const out = await bootAppAsClient(createAppClientPorts({ pointer: w.pointer, attach: w.attach, startHelper: async () => ({ ok: true }) }), { pollMs: 10, waitMs: 60 });
  w.close();
  assert.equal(out.kind, 'prompt');
});

test('criterion 2e: a host that answers but serves no live fleet is not shown as live', async () => {
  const w = world();
  await w.daemon({ live: false, workspaces: 0 });
  const out = await bootAppAsClient(createAppClientPorts({ pointer: w.pointer, attach: w.attach }));
  w.close();
  assert.equal(out.kind, 'prompt');
});
