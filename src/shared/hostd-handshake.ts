// App ↔ daemon attach handshake (#846, B10 of #448). PURE: the policy when an app and the windowless daemon (hostd) come from
// different builds, and the two NDJSON lines that carry it. The attach transport (#457 `attachHostdClient`) sends `helloLine` FIRST and
// forwards nothing unless `checkHelloReply` says ok; the daemon's attach server answers its first line with `answerHello`.

/** Bumped when the app↔daemon wire changes incompatibly (the ONE constant: hostd-protocol.ts, #457). Builds may differ at the same protocol. */
export { HOSTD_PROTOCOL } from './hostd-protocol.ts';

/** The first line a client sends: `{"hello":{"build":"0.5.423","protocol":1}}`. */
export const HELLO_KEY = 'hello';

export interface HandshakeSide {
  /** The app version of that process (`app.getVersion()`). */
  build: string;
  /** `HOSTD_PROTOCOL` of that process. */
  protocol: number;
}

export type AttachDecision = { ok: true } | { ok: false; restart: 'app' | 'daemon'; message: string };

const isProto = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;
const label = (s: HandshakeSide, who: string): string => `${who} (v${s.build || '?'}, protocole ${isProto(s.protocol) ? s.protocol : 'inconnu'})`;

/** Same protocol ⇒ attach (builds may differ). Any other protocol — newer OR older client — is refused, naming both sides and the one
 *  to restart: a client NEWER than the daemon needs the daemon restarted (the installed build is newer than what runs); a client OLDER
 *  needs the app restarted. Never a silent partial attach. */
export function decideAttach(i: { client: HandshakeSide; daemon: HandshakeSide }): AttachDecision {
  const { client, daemon } = i;
  const both = `${label(client, 'l’app')} et ${label(daemon, 'le daemon')}`;
  if (!isProto(client.protocol)) return { ok: false, restart: 'app', message: `Protocole de l’app illisible : ${both} — relancez l’app.` };
  if (!isProto(daemon.protocol)) return { ok: false, restart: 'daemon', message: `Protocole du daemon illisible : ${both} — relancez le daemon.` };
  if (client.protocol === daemon.protocol) return { ok: true };
  if (client.protocol > daemon.protocol)
    return { ok: false, restart: 'daemon', message: `L’app est plus récente que le daemon : ${both} — relancez le daemon.` };
  return { ok: false, restart: 'app', message: `L’app est plus ancienne que le daemon : ${both} — relancez l’app.` };
}

export const helloLine = (client: HandshakeSide): string => `${JSON.stringify({ [HELLO_KEY]: client })}\n`;

function sideOf(v: unknown): HandshakeSide | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  return typeof o.build === 'string' && isProto(o.protocol) ? { build: o.build, protocol: o.protocol } : null;
}

/** Daemon side: the first line of a connection. A line that is not a hello (an old client, a stray writer) is a protocol-0 client. */
export function answerHello(line: string, daemon: HandshakeSide): { reply: string; attach: boolean; client: HandshakeSide | null; decision: AttachDecision } {
  let client: HandshakeSide | null = null;
  try {
    client = sideOf((JSON.parse(line) as Record<string, unknown>)?.[HELLO_KEY]);
  } catch {
    /* not JSON */
  }
  const decision = decideAttach({ client: client ?? { build: '?', protocol: 0 }, daemon });
  const body = decision.ok ? { [HELLO_KEY]: daemon, attach: true } : { [HELLO_KEY]: daemon, attach: false, restart: decision.restart, message: decision.message };
  return { reply: `${JSON.stringify(body)}\n`, attach: decision.ok, client, decision };
}

/** Client side: the daemon's answer. The client decides ITSELF too (same policy), so a daemon that predates the handshake — it answers
 *  something else, no `hello` — reads as protocol 0 and is refused rather than half-attached. `daemon` = what to show in the strip. */
export function checkHelloReply(line: string, client: HandshakeSide): { decision: AttachDecision; daemon: HandshakeSide | null } {
  let daemon: HandshakeSide | null = null;
  try {
    daemon = sideOf((JSON.parse(line) as Record<string, unknown>)?.[HELLO_KEY]);
  } catch {
    /* not JSON */
  }
  const decision = decideAttach({ client, daemon: daemon ?? { build: '?', protocol: 0 } });
  return { decision, daemon };
}
