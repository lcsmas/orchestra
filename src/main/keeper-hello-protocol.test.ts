import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideHelloProtocol, KEEPER_PROTOCOL, KEEPER_SERVED_PROTOCOLS } from '../shared/keeper-protocol.ts';

// ISSUE #459 criterion 4 — the `hello` carries `protocol: <int>`; an unknown version is refused with a reason naming both
// versions; a known one is served; no field = served as protocol 0 and logged ONCE. Every arm drives the REAL keeper daemon
// (src/keeper/index.ts) over its unix socket; the "client carries it" arm drives the REAL keeper-client.ts `killKeeper`.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const KEEPER = path.join(REPO, 'src', 'keeper', 'index.ts');
const REGISTER = path.join(REPO, 'scripts', '.r2-register.mjs');
const WS = 'ws459';

interface Rig {
  home: string;
  sock: string;
  log: string;
  child: ChildProcess;
}

async function startKeeper(): Promise<Rig> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'k459-'));
  const dir = path.join(home, 'keepers');
  fs.mkdirSync(dir, { recursive: true });
  const sock = path.join(dir, `${WS}.sock`);
  const log = path.join(dir, `${WS}.log`);
  const child = spawn(process.execPath, ['--experimental-strip-types', KEEPER, WS, sock, path.join(dir, `${WS}.pid`), log], {
    stdio: 'ignore',
    env: { ...process.env, ORCHESTRA_HOME: home },
  });
  for (let i = 0; i < 100 && !(fs.existsSync(sock) && /listening/.test(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '')); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(fs.existsSync(sock), 'the keeper never listened');
  return { home, sock, log, child };
}

function stop(r: Rig): void {
  try {
    r.child.kill('SIGKILL');
  } catch {
    /* gone */
  }
  fs.rmSync(r.home, { recursive: true, force: true });
}

/** Send one raw hello line, collect what the keeper answers within `ms`. */
function hello(
  sock: string,
  frame: Record<string, unknown>,
  ms = 600,
  /** sockets pushed here stay OPEN (a keeper with no attached client and no session shuts itself down after a short grace) */
  keep: net.Socket[] = [],
): Promise<{ replies: Record<string, unknown>[]; closed: boolean }> {
  return new Promise((resolve) => {
    const s = net.connect(sock);
    keep.push(s);
    const replies: Record<string, unknown>[] = [];
    let closed = false;
    let buf = '';
    s.on('data', (d) => {
      buf += String(d);
      for (const l of buf.split('\n').slice(0, -1)) replies.push(JSON.parse(l));
      buf = buf.slice(buf.lastIndexOf('\n') + 1);
    });
    s.on('close', () => (closed = true));
    s.on('error', () => undefined); // the keeper destroys a refused / preempted socket
    s.on('connect', () => s.write(JSON.stringify(frame) + '\n'));
    setTimeout(() => {
      resolve({ replies, closed });
    }, ms);
  });
}

const count = (log: string, re: RegExp): number => (fs.readFileSync(log, 'utf8').match(re) ?? []).length;

test('4a. an UNKNOWN protocol is refused with a reason naming both versions', async () => {
  const r = await startKeeper();
  try {
    const out = await hello(r.sock, { t: 'hello', wsId: WS, protocol: 99 });
    const err = out.replies.find((f) => f.t === 'err');
    assert.ok(err, `no refusal: ${JSON.stringify(out)}`);
    assert.match(String(err.msg), /protocol 99/, 'names the client version');
    assert.match(String(err.msg), new RegExp(`serves protocol ${KEEPER_SERVED_PROTOCOLS.join(', ')}`), 'names the keeper versions');
    assert.ok(!out.replies.some((f) => f.t === 'helloAck'), 'a refused hello must not be acked');
    assert.ok(out.closed, 'the refused connection is closed');
  } finally {
    stop(r);
  }
});

test('4b. a KNOWN protocol is served (helloAck, no refusal)', async () => {
  const r = await startKeeper();
  try {
    const out = await hello(r.sock, { t: 'hello', wsId: WS, protocol: KEEPER_PROTOCOL });
    assert.ok(out.replies.some((f) => f.t === 'helloAck'), JSON.stringify(out));
    assert.ok(!out.replies.some((f) => f.t === 'err'), JSON.stringify(out));
    assert.equal(count(r.log, /without a protocol field/g), 0, 'a hello WITH the field is not legacy');
  } finally {
    stop(r);
  }
});

test('4c. a hello with NO field is served as protocol 0 and logged ONCE', async () => {
  const r = await startKeeper();
  try {
    for (let i = 0; i < 3; i++) {
      const out = await hello(r.sock, { t: 'hello', wsId: WS });
      assert.ok(out.replies.some((f) => f.t === 'helloAck'), `attach ${i}: ${JSON.stringify(out)}`);
    }
    assert.equal(count(r.log, /hello without a protocol field — served as protocol 0/g), 1, 'logged exactly once for 3 attaches');
  } finally {
    stop(r);
  }
});

test('4d. the REAL client (keeper-client killKeeper) puts `protocol` in its hello', async () => {
  const r = await startKeeper();
  try {
    const script = path.join(r.home, 'drive.mjs');
    fs.writeFileSync(script, `const kc = await import(${JSON.stringify(path.join(REPO, 'src/main/keeper-client.ts'))});\nawait kc.killKeeper(${JSON.stringify(WS)}, 'test-459');\n`);
    execFileSync(process.execPath, ['--experimental-strip-types', '--import', REGISTER, script], {
      env: { ...process.env, ORCHESTRA_HOME: r.home },
      stdio: 'pipe',
      timeout: 60_000,
    });
    const log = fs.readFileSync(r.log, 'utf8');
    assert.match(log, /client attached/, `the client's hello never reached the keeper:\n${log}`);
    assert.doesNotMatch(log, /without a protocol field/, 'the real client sent a hello with NO protocol field');
    assert.doesNotMatch(log, /refusing hello/);
  } finally {
    stop(r);
  }
});

// MUST-FAIL arms: the instruments above can tell a broken keeper from a good one.
test('4e. must-FAIL: the decision refuses 99, a string and 1.5, and serves absent as protocol 0 (a keeper that skipped it would ack protocol 99)', () => {
  assert.equal(decideHelloProtocol(99).serve, false);
  assert.equal(decideHelloProtocol('1').serve, false);
  assert.equal(decideHelloProtocol(1.5).serve, false);
  assert.deepEqual(decideHelloProtocol(undefined), { serve: true, protocol: 0, legacy: true });
  assert.deepEqual(decideHelloProtocol(0), { serve: true, protocol: 0, legacy: false });
  const d = decideHelloProtocol(7);
  assert.ok(!d.serve && /7/.test(d.reason) && new RegExp(String(KEEPER_PROTOCOL)).test(d.reason));
});

test('4f. must-FAIL control: the log-once counter is not vacuous (a no-field hello DOES log, a protocol hello does not)', async () => {
  const r = await startKeeper();
  try {
    await hello(r.sock, { t: 'hello', wsId: WS, protocol: KEEPER_PROTOCOL });
    assert.equal(count(r.log, /without a protocol field/g), 0);
    await hello(r.sock, { t: 'hello', wsId: WS });
    assert.equal(count(r.log, /without a protocol field/g), 1);
  } finally {
    stop(r);
  }
});
