// #457 × #846 — binds #846's pure handshake (src/shared/hostd-handshake.ts) to the attach transport's seams. The client sends `helloLine` FIRST on every (re)connect and forwards
// nothing unless `checkHelloReply` says ok (a refusal carries `decision.message`, which index.ts shows in the window's error box); the daemon answers its first line with `answerHello`.
// The daemon build goes to the update strip through `daemonBuildSink` — #846's app-update-host binds `setDaemonBuild` to it (`bindDaemonBuild`), null on disconnect.
import { answerHello, checkHelloReply, helloLine } from '../shared/hostd-handshake.ts';
import { HOSTD_PROTOCOL } from '../shared/hostd-protocol.ts';

let daemonBuildSink: (build: string | null) => void = () => {};
/** #846's app-update-host calls this once with its `setDaemonBuild`. */
export function bindDaemonBuild(fn: (build: string | null) => void): void {
  daemonBuildSink = fn;
}

/** The client's three seams. `pid` rides on the hello so a reconnecting app replaces its own stale socket (transport lock); the daemon's pid comes back as `hostPid` (restart detection). */
export function clientHandshake(build: string, pid: number = process.pid, protocol: number = HOSTD_PROTOCOL) {
  const me = { build, protocol };
  return {
    helloLine: (): string => JSON.stringify({ ...(JSON.parse(helloLine(me)) as object), pid }),
    checkReply: (line: string): { ok: true; build?: string; hostPid?: number } | { ok: false; message: string } => {
      const { decision, daemon } = checkHelloReply(line, me);
      if (!decision.ok) return { ok: false, message: decision.message };
      let hostPid: number | undefined;
      try {
        const p = (JSON.parse(line) as { hostPid?: unknown }).hostPid;
        if (typeof p === 'number') hostPid = p;
      } catch {
        /* judged ok above */
      }
      return { ok: true, build: daemon?.build, hostPid };
    },
    onDaemonBuild: (b: string | null): void => daemonBuildSink(b),
  };
}

/** The daemon's `answerHello` for `createAttachServer`: #846's reply (attach / refused with the side to restart) plus the daemon's pid; `pid` of the hello feeds the same-pid replacement. */
export function serverHandshake(build: string, hostPid: number = process.pid, protocol: number = HOSTD_PROTOCOL) {
  const daemon = { build, protocol };
  return (line: string): { ok: boolean; reply: string; pid?: number } => {
    const r = answerHello(line, daemon);
    let pid: number | undefined;
    try {
      const p = (JSON.parse(line) as { pid?: unknown }).pid;
      if (typeof p === 'number') pid = p;
    } catch {
      /* a non-JSON first line is a protocol-0 client: refused by answerHello */
    }
    return { ok: r.attach, reply: JSON.stringify({ ...(JSON.parse(r.reply) as object), hostPid }), pid };
  };
}
