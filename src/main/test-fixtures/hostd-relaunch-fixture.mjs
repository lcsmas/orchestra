// Rig fixture (#846): a stand-in DAEMON process that runs the product's own relaunch (app-relaunch.ts) + handshake (hostd-handshake.ts)
// + strip (app-update.ts) modules, wired the way app-update-host.ts wires them, minus Electron. Spawned by the supervisor the test plays
// (systemd's `Restart=` + `systemctl --user restart`). Control socket: NDJSON lines — a hello, `ping`, `strip`, `relaunch <by>`.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRelauncher } from '../app-relaunch.ts';
import { createAppUpdateMonitor } from '../app-update.ts';
import { answerHello, HOSTD_PROTOCOL } from '../../shared/hostd-handshake.ts';
import { decideStrip } from '../../shared/app-update.ts';

const E = process.env;
const dir = E.FIX_DIR, installed = E.FIX_INSTALLED, target = E.FIX_TARGET;
const logf = (m) => fs.appendFileSync(path.join(dir, 'daemon.log'), `${process.pid} ${m}\n`);
const stat = (p) => { try { const s = fs.statSync(p); return s.isFile() ? { ino: s.ino, size: s.size, mtimeMs: s.mtimeMs } : null; } catch { return null; } };
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };

const monitor = createAppUpdateMonitor({ path: installed, stat, read, push: () => {}, info: logf });
const update = () => decideStrip({ boot: monitor.current(), installed: monitor.installed(), daemonBuild: null });

/** `systemctl --user restart` of the unit: the supervisor's own socket (the rig's stand-in for restartHostdUnit). */
const restartUnit = () => new Promise((resolve) => {
  const c = net.connect(E.FIX_SUP_SOCK, () => c.write('restart\n'));
  let buf = '';
  c.on('data', (d) => { buf += d; if (buf.includes('\n')) { c.end(); resolve(JSON.parse(buf)); } });
  c.on('error', (e) => resolve({ ok: false, error: String(e) }));
});

const relaunchApp = createRelauncher({
  target, pid: process.pid, update, executable: (p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } },
  role: () => 'hostd',
  // the must-FAIL arm: a daemon that does not know it runs in a unit (today's behavior) takes the detached-sh form
  systemdManaged: () => !!E.INVOCATION_ID && !!E.ORCHESTRA_HOSTD_UNIT && E.FIX_MUTANT !== 'ignore-systemd',
  restartUnit: () => restartUnit,
  spawnExec: (argv) => { spawn('/bin/sh', argv, { detached: true, stdio: 'ignore', env: process.env }).unref(); },
  quit: () => process.exit(0),
  after: (fn, ms) => setTimeout(fn, ms),
  now: () => Date.now(),
  log: logf,
});

const pidfile = path.join(dir, `daemon-${process.pid}`);
fs.writeFileSync(pidfile, String(process.pid));
const cleanup = () => { try { fs.unlinkSync(pidfile); } catch {} };
process.on('exit', cleanup);
process.on('SIGTERM', () => process.exit(0));

const server = net.createServer((sock) => {
  let buf = '';
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.startsWith('{')) {
        const a = answerHello(line, { build: E.FIX_BUILD, protocol: Number(E.FIX_PROTOCOL ?? HOSTD_PROTOCOL) });
        sock.write(a.reply);
        if (!a.attach) sock.end();
      } else if (line === 'ping') sock.write(`${JSON.stringify({ pid: process.pid })}\n`);
      else if (line === 'strip') { monitor.check(); sock.write(`${JSON.stringify(update())}\n`); }
      else if (line.startsWith('relaunch ')) { monitor.check(); sock.write(`${JSON.stringify(relaunchApp({ requireUpdate: false, quitDelayMs: 100, by: line.slice(9) }))}\n`); }
    }
  });
  sock.on('error', () => {});
});
try { fs.unlinkSync(E.FIX_SOCK); } catch {}
server.listen(E.FIX_SOCK, () => logf('daemon ready'));
