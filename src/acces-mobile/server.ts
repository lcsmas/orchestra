// Accès mobile server (#334, ADR 0006): the ONLY network-facing code of the feature. Plain Node (no Electron) so node --test drives
// it with a stub upstream. Listens on a 0600 Unix socket only (index.ts); HTTPS + tailnet exposure come from `tailscale serve`, which sets
// `Tailscale-User-Login` and strips any client-sent copy (tailscale.com/kb/1312/serve). Every request needs that identity;
// every /api/* request ALSO needs the current token. Main is reached only through `upstream` (the 0600 hooks socket).

import { jsqrSource } from './jsqr-src.ts';
import http from 'node:http';
import crypto from 'node:crypto';
import { sameLogin } from '../shared/acces-mobile.ts';
import { MOBILE_LAUNCH_MAX_PATH, MOBILE_LAUNCH_TIMEOUT_MS, createLaunchLimiter, parseMobileLaunch } from '../shared/acces-mobile-launch.ts';
import { MOBILE_ATTACH_MAX_BODY, MOBILE_SEND_MAX_BODY, MOBILE_SEND_MAX_CHARS, parseMobileAttachments, validRewindId } from '../shared/acces-mobile-conversation.ts';
import { REFUSED_DRAIN_MAX_BYTES, REFUSED_LINGER_MAX_MS, refusedDrainStep, type RefusedDrainStep } from '../shared/acces-mobile-refusal-drain.ts';
import { APP_JS, INDEX_HTML, MANIFEST_JSON } from './page.ts';
import { CONVERSATION_CSS, CONVERSATION_JS } from './conversation.ts';
import { LAUNCH_CSS, LAUNCH_JS } from './launch.ts';
import { PWA_ICONS } from './icons.ts';
import { SW_JS } from './sw.ts';
import { BLOC_HTML_MAX_SOURCE_BYTES } from '../shared/reply-segments.ts'; // the ONE cap: what splitReply renders is what the mint accepts
import { BLOC_ID_RE, BLOC_ROUTE_HEADERS, BLOC_ROUTE_PREFIX, BLOC_ID_TTL_MS, blocDocument, createBlocStore, tokenDigest } from './bloc-route.ts';

export type Upstream = (route: string, body: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
/** A long-lived upstream (main's `/mobile/stream`): one parsed JSON value per line; returns the abort. */
export type UpstreamStream = (route: string, onMessage: (m: unknown) => void, onEnd: () => void) => () => void;

export interface AccesMobileServerOptions {
  /** Read at EVERY request so a regenerated token applies at once. Throw / '' ⇒ every /api request is refused. */
  readToken: () => string;
  /** The single allowed Tailscale login. '' ⇒ every request is refused. */
  allowedLogin: string;
  upstream: Upstream;
  upstreamStream?: UpstreamStream;
  /** How often an open stream re-checks that its token is still THE token (regenerate / turn-off cut it). */
  streamRecheckMs?: number;
  /** One line per refusal — reason + method + path, never a header value. Rate-limited (see REFUSAL_LOG_BURST). */
  log?: (line: string) => void;
  /** Monotonic clock (ms) for the refusal-log windows; tests inject one. */
  now?: () => number;
  /** #408 bounds of the post-413 drain (defaults: REFUSED_DRAIN_MAX_BYTES / REFUSED_LINGER_MAX_MS); tests and the rig shrink them. */
  refusedDrainMaxBytes?: number;
  refusedLingerMaxMs?: number;
}

/** A colleague on the tailnet can make the server refuse requests as fast as serve forwards them; each refusal used to be one line
 *  in main's synchronous log (#334 review: 190k lines / 5 s evicted orchestra.log). At most this many lines per window, then ONE
 *  summary line when the window rolls over. */
export const REFUSAL_LOG_BURST = 20;
export const REFUSAL_LOG_WINDOW_MS = 60_000;

/** One budget PER REASON: a colleague's wrong-identity flood must never hide a bad-token attempt carrying the owner's identity
 *  (#334 re-review). Clock = monotonic by default, so a wall-clock step back cannot freeze the window. */
function rateLimitedLog(log: (l: string) => void, now: () => number): (reason: string, line: string) => void {
  const budgets = new Map<string, { windowStart: number; count: number; suppressed: number }>();
  return (reason, line) => {
    const t = now();
    let b = budgets.get(reason);
    if (!b) budgets.set(reason, (b = { windowStart: t, count: 0, suppressed: 0 }));
    if (t - b.windowStart >= REFUSAL_LOG_WINDOW_MS) {
      if (b.suppressed > 0) log(`refusals: ${b.suppressed} more ${reason} suppressed in the last ${Math.round((t - b.windowStart) / 1000)} s`);
      b.windowStart = t;
      b.count = 0;
      b.suppressed = 0;
    }
    if (b.count < REFUSAL_LOG_BURST) {
      b.count++;
      log(line);
    } else {
      b.suppressed++;
    }
  };
}

const SECURITY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

const STATIC: Record<string, { type: string; body: string | Buffer }> = {
  '/': { type: 'text/html; charset=utf-8', body: INDEX_HTML },
  '/app.js': { type: 'text/javascript; charset=utf-8', body: APP_JS },
  '/sw.js': { type: 'text/javascript; charset=utf-8', body: SW_JS },
  '/manifest.webmanifest': { type: 'application/manifest+json', body: MANIFEST_JSON },
  '/conversation.js': { type: 'text/javascript; charset=utf-8', body: CONVERSATION_JS },
  '/conversation.css': { type: 'text/css; charset=utf-8', body: CONVERSATION_CSS },
  '/launch.js': { type: 'text/javascript; charset=utf-8', body: LAUNCH_JS },
  '/launch.css': { type: 'text/css; charset=utf-8', body: LAUNCH_CSS },
  // loaded on demand by an UNPAIRED page (in-app QR pairing); not in the service worker's shell
  '/jsqr.js': { type: 'text/javascript; charset=utf-8', body: jsqrSource() },
  ...Object.fromEntries(PWA_ICONS.map((i) => [i.path, { type: 'image/png', body: i.png }])),
};

/** At most this many live streams at once (one per open phone page is the normal case). */
export const MAX_STREAMS = 8;
/** At most this many sends / answers / launches waiting on main at once (each may wait 45 s on a cold session start) — #338 review m1, #375. */
export const MAX_WRITES_IN_FLIGHT = 4;
/** The only paths a POST may reach. Every other method / path pair is a 405. */
const POST_PATHS = new Set(['/api/seen', '/api/send', '/api/answer', '/api/permission', '/api/launch', '/api/interrupt', '/api/rewind-preview', '/api/rewind', '/api/archive', '/api/relaunch', '/api/bloc']);
/** Main routes bounded by MAX_WRITES_IN_FLIGHT (they act on an agent session — a rewind preview may wake one). */
const WRITE_ROUTES = new Set(['/mobile/send', '/mobile/answer', '/mobile/permission', '/mobile/launch', '/mobile/interrupt', '/mobile/rewind-preview', '/mobile/rewind', '/mobile/archive', '/mobile/relaunch']);

/** Constant-time compare on fixed-length digests (lengths never leak, unequal lengths never throw). */
export function tokenMatches(presented: string, expected: string): boolean {
  if (!presented || !expected) return false;
  const a = crypto.createHash('sha256').update(presented).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function bearer(req: http.IncomingMessage): string {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return '';
  const m = /^Bearer ([A-Za-z0-9_-]{16,256})$/.exec(h.trim());
  return m ? m[1] : '';
}

export function createAccesMobileServer(opts: AccesMobileServerOptions): http.Server {
  const log = rateLimitedLog(opts.log ?? (() => {}), opts.now ?? (() => performance.now()));
  const readTokenSafe = (): string => {
    try {
      return opts.readToken().trim();
    } catch {
      return '';
    }
  };
  let openStreams = 0;
  let writesInFlight = 0;
  // #376: at most MOBILE_LAUNCH_PER_WINDOW launches per rolling minute, whoever asks (this process is the only caller of main's launch).
  const launches = createLaunchLimiter(opts.now ?? (() => performance.now()));
  // #408: a socket whose body was refused with a 413 is closing — a request pipelined behind it must not run (its answer would be orphaned, a stream leaked).
  const refusedSockets = new WeakSet<object>();
  // #421: the ids of the bloc HTML route, in memory only — they die with this process (Accès mobile off) and with the token that minted them.
  const blocs = createBlocStore(opts.now ?? (() => performance.now()));
  return http.createServer((req, res) => {
    req.on('error', () => {});
    res.on('error', () => {});
    if (refusedSockets.has(req.socket)) return void req.resume();
    const method = req.method ?? 'GET';
    const pathOnly = (req.url ?? '/').split('?')[0].split('#')[0];
    const refuse = (code: 400 | 401 | 403 | 404 | 405 | 413 | 415 | 429, reason: string): void => {
      // a bloc id is a credential while it lives: never in the log
      log(reason, `refused ${code} ${reason} ${method} ${(pathOnly.startsWith(BLOC_ROUTE_PREFIX) ? BLOC_ROUTE_PREFIX + '…' : pathOnly).slice(0, 80)}`);
      res.writeHead(code, { ...SECURITY_HEADERS, 'Content-Length': '0' }).end();
    };
    /** 413 (#408): the whole answer (no body) is flushed but the response is NOT ended — ending it makes node destroy the socket under a sender
     *  that is still pushing, and the kernel's RST then costs it the unread 413. `Connection: close` tells the client not to reuse the socket. */
    const refuseTooLarge = (): void => {
      log('too-large', `refused 413 too-large ${method} ${pathOnly.slice(0, 80)}`);
      refusedSockets.add(req.socket);
      res.writeHead(413, { ...SECURITY_HEADERS, 'Content-Length': '0', Connection: 'close' });
      res.flushHeaders();
    };

    // 1) Identity — every request, static shell included. A Tailscale-User-Login header can only come from `serve` (it strips
    //    client copies) or from a local process, which the token below still stops.
    const login = req.headers['tailscale-user-login'];
    if (!opts.allowedLogin) return refuse(403, 'no-allowed-login');
    if (typeof login !== 'string' || login === '') return refuse(403, 'no-identity');
    if (!sameLogin(login, opts.allowedLogin)) return refuse(403, 'wrong-identity');

    // GET everywhere; POST only for the state changes (« seen », send, answer, launch, interrupt, rewind, archive, relaunch). Ids travel in the query string; send / answer / launch have a body.
    if (method !== 'GET' && !(method === 'POST' && POST_PATHS.has(pathOnly))) return refuse(405, 'method');

    // 2) The static shell: no data in it, identity is enough (a navigation cannot carry a bearer header).
    const asset = STATIC[pathOnly];
    if (asset) {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset.type });
      res.end(asset.body);
      return;
    }

    // 2b) #421: a bloc HTML frame. Identity (above) + an unguessable id; NO bearer (a frame navigation cannot carry one, and none is read);
    //     its OWN headers — never SECURITY_HEADERS (X-Frame-Options DENY would forbid the shell to frame it).
    if (pathOnly.startsWith(BLOC_ROUTE_PREFIX)) {
      if (method !== 'GET') return refuse(405, 'method');
      const blocId = pathOnly.slice(BLOC_ROUTE_PREFIX.length);
      if (!BLOC_ID_RE.test(blocId)) return refuse(404, 'bloc-unknown');
      const current = readTokenSafe();
      if (!current) return refuse(404, 'bloc-no-token');
      const hit = blocs.read(blocId, tokenDigest(current));
      if (!hit.ok) return refuse(404, `bloc-${hit.reason}`);
      // The setting is main's: off ⇒ no model HTML is served even for a live id. Fail closed (an unreachable main serves nothing).
      opts.upstream('/mobile/bloc-enabled', {}, 5000).then(
        (out) => {
          if ((out as { enabled?: unknown } | null)?.enabled !== true) return refuse(404, 'bloc-off');
          const html = blocDocument(hit.source);
          res.writeHead(200, { ...BLOC_ROUTE_HEADERS, 'Content-Length': String(Buffer.byteLength(html)) });
          res.end(html);
        },
        (e: unknown) => {
          log('upstream', `upstream /mobile/bloc-enabled failed: ${e instanceof Error ? e.message : String(e)}`);
          res.writeHead(502, { ...SECURITY_HEADERS, 'Content-Length': '0' }).end();
        },
      );
      return;
    }
    if (!pathOnly.startsWith('/api/')) return refuse(404, 'not-found');

    // 3) Data: identity AND the current token. The token is never read from the query string.
    const expected = readTokenSafe();
    const presented = bearer(req);
    if (!presented) return refuse(401, 'no-token');
    if (!tokenMatches(presented, expected)) return refuse(401, 'bad-token');

    const json = (code: number, obj: unknown): void => {
      res.writeHead(code, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const relay = (route: string, body: Record<string, unknown>, timeoutMs?: number): void => {
      const isWrite = WRITE_ROUTES.has(route);
      if (isWrite) {
        if (writesInFlight >= MAX_WRITES_IN_FLIGHT) return refuse(429, 'too-many-writes');
        // #376: checked after the in-flight bound, so a launch refused for that reason does not spend the minute's budget.
        if (route === '/mobile/launch' && !launches.take()) return refuse(429, 'launch-rate');
        writesInFlight++;
      }
      const done = (): void => {
        if (isWrite) writesInFlight--;
      };
      opts.upstream(route, body, timeoutMs).finally(done).then(
        (out) => json(200, out),
        (e: unknown) => {
          log('upstream', `upstream ${route} failed: ${e instanceof Error ? e.message : String(e)}`);
          json(502, { ok: false, error: 'Orchestra unreachable' });
        },
      );
    };
    const query = new URLSearchParams((req.url ?? '').split('?')[1]?.split('#')[0] ?? '');
    const wsId = (): string | null => {
      const id = query.get('id');
      return id && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : null;
    };
    if (pathOnly === '/api/workspaces') return relay('/mobile/workspaces', {});
    if (pathOnly === '/api/repos') return relay('/mobile/repos', {});
    if (pathOnly === '/api/conversation') {
      const id = wsId();
      return id ? relay('/mobile/conversation', { id }) : refuse(400, 'bad-id');
    }
    if (pathOnly === '/api/skills') {
      // A workspace's `/` menu (?id=), or a registered repo's for the launch form (?repo=, checked against the repos in main).
      const repo = query.get('repo');
      if (repo !== null) return repo && repo.length <= MOBILE_LAUNCH_MAX_PATH && !repo.includes('\0') ? relay('/mobile/skills', { repoPath: repo }) : refuse(400, 'bad-repo');
      const id = wsId();
      return id ? relay('/mobile/skills', { id }) : refuse(400, 'bad-id');
    }
    if (pathOnly === '/api/seen' && method === 'POST') {
      const id = wsId();
      return id ? relay('/mobile/seen', { id }) : refuse(400, 'bad-id');
    }
    /** The body is read ONLY after identity + token passed: JSON, capped at `maxBytes` (a readable 413, then a bounded drain — see
     *  refusedDrainStep). Bytes are counted per chunk (a 20 MB send must not rescan its whole prefix on every chunk). */
    const readJson = (then: (body: Record<string, unknown>) => void, maxBytes = MOBILE_SEND_MAX_BODY): void => {
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return refuse(415, 'not-json');
      let chunks: Buffer[] = [];
      let size = 0;
      let tooBig = false;
      let discarded = 0;
      let lingerExpired = false;
      let lingerTimer: NodeJS.Timeout | undefined;
      // After the 413 the sender is read-and-discarded, then held unread, then cut at the deadline (#408) — never closed while it is still pushing.
      const apply = (step: RefusedDrainStep): void => {
        if (step === 'hold') req.pause();
        else if (step === 'done') {
          clearTimeout(lingerTimer);
          res.end();
        } else if (step === 'cut') {
          clearTimeout(lingerTimer);
          req.socket.destroy();
        }
      };
      const stepNow = (requestEnded: boolean): RefusedDrainStep =>
        refusedDrainStep({ discardedBytes: discarded, requestEnded, lingerExpired, maxBytes: opts.refusedDrainMaxBytes ?? REFUSED_DRAIN_MAX_BYTES });
      req.on('data', (c: Buffer) => {
        if (tooBig) {
          discarded += c.length;
          apply(stepNow(false));
          return;
        }
        size += c.length;
        if (size > maxBytes) {
          tooBig = true;
          chunks = [];
          refuseTooLarge();
          lingerTimer = setTimeout(() => {
            lingerExpired = true;
            apply(stepNow(false));
          }, opts.refusedLingerMaxMs ?? REFUSED_LINGER_MAX_MS);
          lingerTimer.unref();
          res.on('close', () => clearTimeout(lingerTimer));
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (tooBig) return apply(stepNow(true));
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return refuse(400, 'bad-json');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(400, 'bad-json');
        then(body as Record<string, unknown>);
      });
    };
    if (pathOnly === '/api/send' && method === 'POST') {
      // #338: the human's message — the desktop composer's path in main.
      const id = wsId();
      if (!id) return refuse(400, 'bad-id');
      return readJson((body) => {
        const text = body.text;
        // Files attached on the phone (images / PDFs): shape-checked here, re-validated in main; a send may be files alone.
        const atts = parseMobileAttachments(body.attachments);
        if (!atts.ok) return refuse(400, 'bad-attachments');
        if (typeof text !== 'string' || (!text.trim() && !atts.images.length) || text.length > MOBILE_SEND_MAX_CHARS) return refuse(400, 'bad-text');
        // A cold session start (CLI boot) can take seconds: give main time to say whether the message was taken.
        relay('/mobile/send', atts.images.length ? { id, text, attachments: atts.images } : { id, text }, 45_000);
      }, MOBILE_ATTACH_MAX_BODY);
    }
    if (pathOnly === '/api/answer' && method === 'POST') {
      // #339: answer a parked AskUserQuestion. Shape-checked here, validated against the real question in main.
      const id = wsId();
      const requestId = query.get('request');
      if (!id) return refuse(400, 'bad-id');
      if (!requestId || !/^[A-Za-z0-9_-]{1,200}$/.test(requestId)) return refuse(400, 'bad-request-id');
      return readJson((body) => {
        const answers = body.answers;
        const okShape =
          !!answers && typeof answers === 'object' && !Array.isArray(answers) &&
          Object.values(answers).every((v) => Array.isArray(v) && v.length <= 50 && v.every((l) => typeof l === 'string' && l.length <= 2000));
        if (!okShape) return refuse(400, 'bad-answers');
        relay('/mobile/answer', { id, requestId, answers }, 15_000);
      });
    }
    if (pathOnly === '/api/permission' && method === 'POST') {
      // #458: allow / deny a parked permission request. Shape-checked here, matched to the live request in main.
      const id = wsId();
      const requestId = query.get('request');
      if (!id) return refuse(400, 'bad-id');
      if (!requestId || !/^[A-Za-z0-9_-]{1,200}$/.test(requestId)) return refuse(400, 'bad-request-id');
      return readJson((body) => {
        if (body.behavior !== 'allow' && body.behavior !== 'deny') return refuse(400, 'bad-behavior');
        relay('/mobile/permission', { id, requestId, behavior: body.behavior }, 15_000);
      });
    }
    if (pathOnly === '/api/launch' && method === 'POST') {
      // #375: start a workspace from the phone. Body read after identity + token; shape-checked here (a prompt is required, a request id
      // is required), the registered repo and the request-id repeat are decided in main. Nothing but {repoPath, prompt, requestId} is relayed.
      // Images / PDFs ride the first message: the body may weigh what a conversation send does.
      return readJson((body) => {
        const parsed = parseMobileLaunch(body);
        if (!parsed.ok) return refuse(400, 'bad-launch');
        relay('/mobile/launch', { ...parsed.launch }, MOBILE_LAUNCH_TIMEOUT_MS);
      }, MOBILE_ATTACH_MAX_BODY);
    }
    if (pathOnly === '/api/relaunch' && method === 'POST') {
      // « Relancer Orchestra » (the desktop banner's relaunch, any version). No body; main refuses before quitting or answers then quits.
      return relay('/mobile/relaunch', {}, 15_000);
    }
    if (pathOnly === '/api/interrupt' && method === 'POST') {
      // Stop the running turn — the desktop's ■ / Esc. No body.
      const id = wsId();
      return id ? relay('/mobile/interrupt', { id }, 15_000) : refuse(400, 'bad-id');
    }
    if (pathOnly === '/api/archive' && method === 'POST') {
      // Archive the workspace (and its subtree) — the desktop sidebar's archive. No body. Stopping a session + its keeper takes seconds.
      const id = wsId();
      return id ? relay('/mobile/archive', { id }, 30_000) : refuse(400, 'bad-id');
    }
    if ((pathOnly === '/api/rewind' || pathOnly === '/api/rewind-preview') && method === 'POST') {
      // Rewind to a user turn (the desktop bubble's ↺): the target is checked against the conversation in main. No body. A rewind restores
      // files, stops the session and waits its keeper out: give it time.
      const id = wsId();
      const rewindId = query.get('rewind');
      if (!id) return refuse(400, 'bad-id');
      if (!validRewindId(rewindId)) return refuse(400, 'bad-rewind-id');
      return pathOnly === '/api/rewind' ? relay('/mobile/rewind', { id, rewindId }, 60_000) : relay('/mobile/rewind-preview', { id, rewindId }, 30_000);
    }
    if (pathOnly === '/api/bloc' && method === 'POST') {
      // #421: an id for ONE bloc's source (the phone's page already holds the reply). Held here, minted to the token that asked; the frame
      // loads /bloc/<id>. Body read after identity + token.
      return readJson((body) => {
        const source = body.source;
        if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > BLOC_HTML_MAX_SOURCE_BYTES) return refuse(400, 'bad-bloc');
        const id = blocs.mint(source, tokenDigest(presented));
        json(200, { ok: true, id, path: BLOC_ROUTE_PREFIX + id, ttlMs: BLOC_ID_TTL_MS });
      }, BLOC_HTML_MAX_SOURCE_BYTES * 2 + 4096);
    }
    if (pathOnly === '/api/stream') {
      if (!opts.upstreamStream) return refuse(404, 'not-found');
      if (openStreams >= MAX_STREAMS) return refuse(429, 'too-many-streams');
      openStreams++;
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      res.write(': open\n\n');
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        openStreams--;
        clearInterval(recheck);
        abort();
        if (!res.writableEnded) res.end();
      };
      // A stream outlives the request that authenticated it: re-check the token so Regenerate / turning Accès mobile off
      // cuts it within streamRecheckMs, instead of streaming to a revoked phone until it reconnects.
      const recheck = setInterval(() => {
        if (!tokenMatches(presented, readTokenSafe())) close();
      }, opts.streamRecheckMs ?? 5000);
      const abort = opts.upstreamStream(
        '/mobile/stream',
        (m) => {
          if (closed || !m || typeof m !== 'object') return;
          const t = (m as { t?: unknown }).t;
          if (t === 'ping') res.write(': ping\n\n');
          else if (t === 'conv' || t === 'workspaces') res.write(`data: ${JSON.stringify(m)}\n\n`);
        },
        close,
      );
      res.on('close', close);
      return;
    }
    return refuse(404, 'not-found');
  });
}
