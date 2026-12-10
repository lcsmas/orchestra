// #846 criterion 1 (+ 5): the attach handshake over a REAL unix socket — the daemon's attach server answers the first line with
// answerHello, the client sends helloLine and checks the reply with checkHelloReply. Refusal names both sides and the one to restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { answerHello, checkHelloReply, decideAttach, helloLine, HOSTD_PROTOCOL, type AttachDecision, type HandshakeSide } from './hostd-handshake.ts';

type Outcome = { decision: AttachDecision; forwarded: string[]; daemonSaw: string[] };

/** One attach: daemon server (answers the first line, forwards later lines only when attached) ⇄ client (sends nothing before the reply is checked). */
async function attach(client: HandshakeSide, daemon: HandshakeSide, impl: { answer: typeof answerHello; check: typeof checkHelloReply } = { answer: answerHello, check: checkHelloReply }): Promise<Outcome> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostd-hello-'));
  const sock = path.join(dir, 'attach.sock');
  const daemonSaw: string[] = [];
  const server = net.createServer((s) => {
    let first = true, buf = '';
    s.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (first) {
          first = false;
          const a = impl.answer(l, daemon);
          s.write(a.reply);
          if (!a.attach) s.end();
        } else daemonSaw.push(l); // a host call that reached the daemon
      }
    });
    s.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    return await new Promise<Outcome>((resolve, reject) => {
      const c = net.connect(sock, () => c.write(helloLine(client)));
      let buf = '';
      c.on('data', (d) => {
        buf += d;
        if (!buf.includes('\n')) return;
        const { decision } = impl.check(buf.split('\n')[0], client);
        if (decision.ok) c.write('{"id":1,"method":"listWorkspaces","args":[]}\n'); // forwarded only when attached
        setTimeout(() => { c.destroy(); resolve({ decision, forwarded: decision.ok ? ['listWorkspaces'] : [], daemonSaw }); }, 100);
      });
      c.on('error', reject);
    });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The criterion: refused, naming both versions + both protocols and the side to restart, and nothing reached the daemon. */
function assertRefused(o: Outcome, client: HandshakeSide, daemon: HandshakeSide, restart: 'app' | 'daemon') {
  assert.equal(o.decision.ok, false, 'refused');
  if (o.decision.ok) return;
  assert.equal(o.decision.restart, restart);
  for (const needle of [`v${client.build}`, `v${daemon.build}`, `protocole ${client.protocol}`, `protocole ${daemon.protocol}`, restart === 'daemon' ? 'relancez le daemon' : 'relancez l’app'])
    assert.ok(o.decision.message.includes(needle), `message names « ${needle} »: ${o.decision.message}`);
  assert.deepEqual(o.forwarded, [], 'no partial attach: the client forwarded nothing');
  assert.deepEqual(o.daemonSaw, [], 'nothing reached the daemon');
}

const DAEMON: HandshakeSide = { build: '0.5.420', protocol: HOSTD_PROTOCOL };

test('criterion 1: a client NEWER than the daemon is refused, naming both versions — restart the daemon', async () => {
  const client = { build: '0.5.423', protocol: HOSTD_PROTOCOL + 1 };
  assertRefused(await attach(client, DAEMON), client, DAEMON, 'daemon');
});

test('criterion 1: a client OLDER than the daemon is refused, naming both versions — restart the app', async () => {
  const daemon = { build: '0.5.430', protocol: HOSTD_PROTOCOL + 1 };
  const client = { build: '0.5.420', protocol: HOSTD_PROTOCOL };
  assertRefused(await attach(client, daemon), client, daemon, 'app');
});

test('same protocol attaches whatever the builds; a daemon that predates the handshake (no hello) is refused, not half-attached', async () => {
  const o = await attach({ build: '0.5.999', protocol: HOSTD_PROTOCOL }, DAEMON);
  assert.deepEqual(o.decision, { ok: true });
  assert.deepEqual(o.daemonSaw, ['{"id":1,"method":"listWorkspaces","args":[]}']);
  const client = { build: '0.5.423', protocol: HOSTD_PROTOCOL };
  const old = checkHelloReply('{"id":0,"error":"unknown method hello"}', client);
  assert.equal(old.decision.ok, false);
  assert.equal(!old.decision.ok && old.decision.restart, 'daemon');
  assert.equal(decideAttach({ client, daemon: { build: 'x', protocol: 1.5 } }).ok, false, 'a non-integer protocol is refused');
});

test('criterion 5 (must-FAIL arms): a daemon that attaches regardless / a client that trusts it — the same assertion fails', async () => {
  const client = { build: '0.5.423', protocol: HOSTD_PROTOCOL + 1 };
  const silentDaemon = { answer: (l: string, d: HandshakeSide) => ({ ...answerHello(l, d), reply: `${JSON.stringify({ hello: d, attach: true })}\n`, attach: true }), check: (l: string, c: HandshakeSide) => ({ decision: ((JSON.parse(l).attach ? { ok: true } : { ok: false }) as AttachDecision), daemon: checkHelloReply(l, c).daemon }) };
  const o = await attach(client, DAEMON, silentDaemon);
  assert.throws(() => assertRefused(o, client, DAEMON, 'daemon'), 'silent partial attach is caught by the criterion');
  // wrong side: the policy reversed
  const reversed = await attach(client, DAEMON);
  assert.throws(() => assertRefused(reversed, client, DAEMON, 'app'), 'a refusal naming the wrong side is caught');
});
