// Fake Slack (#813 testing decision): a local Socket Mode WebSocket + a Web API stub that RECORDS every call. The Slack process gets
// its base URL through the host's test-only override (`ORCHESTRA_SLACK_API_BASE`, forwarded from main's environment). Used by
// `node --test` (the real Slack process + main's real routes) and by the built-app rig — both assert what SLACK sees.

import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';

/** Web API methods whose docs list only `application/x-www-form-urlencoded` (a JSON body's arguments are ignored). */
const FORM_ONLY = new Set(['conversations.replies', 'conversations.history']);

export interface FakeSlackCall {
  method: string;
  body: Record<string, unknown>;
  /** Which token authorised the call (`bot` | `app` | `user` | `none` | `wrong`). */
  as: 'bot' | 'app' | 'user' | 'none' | 'wrong';
  /** The ts Slack gave a `chat.postMessage`. */
  ts?: string;
  /** When it arrived (ms): a test reads how long the client waited after a 429. */
  at: number;
}

export interface FakeSlack {
  /** `http://127.0.0.1:<port>/api` — hand it to the process as the Web API base. */
  apiBase: string;
  /** What `conversations.info` answers as the channel's name (unset ⇒ `channel_not_found`). */
  setChannelName: (channel: string, name: string) => void;
  calls: FakeSlackCall[];
  /** Every `chat.postMessage`. */
  posts: () => { channel: string; thread_ts?: string; text: string; ts: string }[];
  /** Net reactions on a message, from the add/remove calls in order: `['eyes']` → `['white_check_mark']`. */
  reactionsOn: (channel: string, ts: string) => string[];
  connections: () => number;
  /** How many `apps.connections.open` calls ran (a feature that is off never makes one). */
  opens: () => number;
  acks: () => string[];
  /** Deliver one `events_api` envelope to every connected socket. */
  deliver: (payload: unknown, opts?: { retryAttempt?: number }) => Promise<void>;
  /** What `conversations.replies` / `conversations.history` return for a channel. */
  setThread: (channel: string, messages: { ts: string; user?: string; bot_id?: string; text: string; attachments?: unknown[]; thread_ts?: string; subtype?: string; reply_count?: number; latest_reply?: string }[]) => void;
  /** The next `times` calls of `method` answer 429 with `Retry-After`. */
  rateLimit: (method: string, times: number, retryAfterSeconds: number) => void;
  /** The next call of `method` answers `error`. */
  failNext: (method: string, error: string) => void;
  /** A channel the bot is not simply in: `private` is invisible to it until invited, a public one answers `not_in_channel` until joined. */
  setChannel: (channel: string, state: { private?: boolean; member: boolean }) => void;
  /** The app was installed without this permission: `method` answers `missing_scope`. */
  setMissingScope: (method: string, needed: string | null) => void;
  /** #1082: the owner's 1:1 conversations, as the USER token lists them (the bot is in none but its own); `owner` = whose token it is. */
  setUserIms: (ims: { id: string; user: string }[], owner: string) => void;
  mention: (m: { user: string; channel: string; text: string; ts: string; threadTs?: string; team?: string }) => unknown;
  /** #1075: a `message.channels` event (a plain message of a channel the bot is in; `extra` = subtype, bot_id, files…). */
  channelMessage: (m: { user: string; channel: string; text: string; ts: string; threadTs?: string; team?: string; extra?: Record<string, unknown> }) => unknown;
  /** #1076: what `bots.info` returns (an unknown id answers `bot_not_found`). */
  setBots: (bots: { id: string; name: string; user_id?: string }[]) => void;
  /** #1075: what `users.list` and `users.info` return. */
  setUsers: (users: { id: string; name?: string; real_name?: string; deleted?: boolean; profile?: { display_name?: string; real_name?: string; bot_id?: string } }[]) => void;
  /** #1075: make `conversations.replies` / `.history` of a channel fail with Slack's code (`not_in_channel` = the bot is not there). */
  setChannelError: (channel: string, error: string | null) => void;
  dm: (m: { user: string; channel: string; text: string; ts: string; threadTs?: string; team?: string; subtype?: string }) => unknown;
  /** #1080: the bot's direct conversations (`conversations.list` types=im): the channel and the other person. None by default. */
  setIms: (ims: { id: string; user: string }[]) => void;
  /** #1075: Slack unreachable — sockets dropped and `apps.connections.open` refused until `false`. */
  setDown: (down: boolean) => void;
  /** Slack asks the client to reconnect. */
  disconnect: () => void;
  waitFor: (pred: () => boolean, ms?: number, what?: string) => Promise<void>;
  close: () => Promise<void>;
}

export async function startFakeSlack(tokens: { bot: string; app: string; user?: string }): Promise<FakeSlack> {
  let userIms: { id: string; user: string }[] = [];
  let userOwner = '';
  const calls: FakeSlackCall[] = [];
  const sockets = new Set<WebSocket>();
  const acked: string[] = [];
  let opens = 0;
  const threads = new Map<string, unknown[]>();
  const limits = new Map<string, { left: number; after: number }>();
  const failures = new Map<string, string>();
  const channelNames = new Map<string, string>();
  const channels = new Map<string, { private?: boolean; member: boolean }>();
  const missingScopes = new Map<string, string>();
  let nextTs = 1_700_000_000;
  /** Slack's reads: `replies` = one thread, oldest first; `history` = top-level only, newest first; `oldest` / `latest` exclusive, `limit` + cursor. */
  const page = (method: string, body: Record<string, unknown>, all: { ts: string; thread_ts?: string }[]): Record<string, unknown> => {
    const replies = method === 'conversations.replies';
    const threaded = replies && all.some((m) => m.thread_ts); // a fixture without any `thread_ts` is one thread as a whole
    const scoped = all.filter((m) => (replies ? m.ts === body.ts || (threaded ? m.thread_ts === body.ts : !m.thread_ts) : !m.thread_ts || m.thread_ts === m.ts));
    // Like Slack, `replies` always starts with the thread parent, whatever `oldest` says.
    const within = scoped.filter((m) => (replies && m.ts === body.ts) || ((!body.oldest || Number(m.ts) > Number(body.oldest) || (body.inclusive === 'true' && m.ts === body.oldest)) && (!body.latest || Number(m.ts) < Number(body.latest) || (body.inclusive === 'true' && m.ts === body.latest))));
    within.sort((a, b) => (replies ? 1 : -1) * (Number(a.ts) - Number(b.ts)));
    const start = Number(body.cursor || 0);
    const end = start + Number(body.limit || 100);
    const more = end < within.length;
    return { ok: true, messages: within.slice(start, end), has_more: more, ...(more ? { response_metadata: { next_cursor: String(end) } } : {}) };
  };
  let envelope = 1;
  let ims: { id: string; user: string }[] = [];
  let users: unknown[] = [];
  let bots: { id: string }[] = [];
  let down = false;
  const channelErrors = new Map<string, string>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const method = (req.url ?? '').replace(/^\/api\//, '').split('?')[0];
      let body: Record<string, unknown> = {};
      const raw = Buffer.concat(chunks).toString('utf8');
      const isForm = String(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded');
      try {
        // Like Slack: a method that lists only form bodies (the reads) ignores the arguments of a JSON body (#819-fu `slack read`).
        if (isForm) body = Object.fromEntries(new URLSearchParams(raw));
        else if (!FORM_ONLY.has(method)) body = JSON.parse(raw || '{}');
      } catch {
        /* a malformed body is recorded as empty */
      }
      const auth = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      const as = auth === tokens.bot ? 'bot' : auth === tokens.app ? 'app' : tokens.user && auth === tokens.user ? 'user' : auth ? 'wrong' : 'none';
      calls.push({ method, body, as, at: Date.now() });
      const limit = limits.get(method);
      if (limit && limit.left > 0) {
        limit.left--;
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(limit.after) });
        return res.end(JSON.stringify({ ok: false, error: 'ratelimited' }));
      }
      const reply = (o: Record<string, unknown>): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      const failing = failures.get(method);
      if (failing) {
        failures.delete(method);
        return reply({ ok: false, error: failing });
      }
      if (method === 'apps.connections.open') {
        opens++;
        if (down) return reply({ ok: false, error: 'service_unavailable' });
        if (as !== 'app') return reply({ ok: false, error: 'invalid_auth' });
        return reply({ ok: true, url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/ws` });
      }
      if (as === 'user') {
        // Like Slack with `im:history` + `im:read` only: it reads the owner's 1:1 conversations and posts nothing.
        if (method === 'auth.test') return reply({ ok: true, user_id: userOwner, team_id: 'T0TEAM' });
        if (method === 'conversations.list') return reply({ ok: true, channels: String(body.types) === 'im' ? userIms : [], response_metadata: { next_cursor: '' } });
        if (method === 'conversations.history') {
          if (!userIms.some((c) => c.id === body.channel)) return reply({ ok: false, error: 'channel_not_found' });
          return reply(page(method, body, (threads.get(String(body.channel)) ?? []) as { ts: string; thread_ts?: string }[]));
        }
        if (method === 'conversations.replies' && userIms.some((c) => c.id === body.channel)) return reply(page(method, body, (threads.get(String(body.channel)) ?? []) as { ts: string; thread_ts?: string }[]));
        return reply({ ok: false, error: 'missing_scope', needed: 'chat:write' });
      }
      if (as !== 'bot') return reply({ ok: false, error: 'invalid_auth' });
      if (userIms.some((c) => c.id === body.channel && c.user !== 'U0BOT')) return reply({ ok: false, error: 'channel_not_found' }); // the bot is not in the owner's conversations
      const needed = missingScopes.get(method);
      if (needed) return reply({ ok: false, error: 'missing_scope', needed });
      const channel = channels.get(String(body.channel));
      if (channel && !channel.member && (method === 'conversations.replies' || method === 'conversations.history' || method === 'conversations.join')) {
        if (channel.private) return reply({ ok: false, error: 'channel_not_found' });
        if (method !== 'conversations.join') return reply({ ok: false, error: 'not_in_channel' });
        channel.member = true;
        return reply({ ok: true, channel: { id: body.channel } });
      }
      if (method === 'chat.update') return reply(body.channel && body.ts && body.text ? { ok: true, channel: body.channel, ts: body.ts, text: body.text } : { ok: false, error: 'invalid_arguments' });
      // Like Slack: a post to a member id lands in the app's direct message with them, and answers that `D…` channel.
      if (method === 'chat.postMessage') {
        const ts = `${nextTs++}.000100`;
        calls[calls.length - 1].ts = ts; // what `posts()` answers: a test replies in that thread
        return reply({ ok: true, channel: /^[UW]/.test(String(body.channel)) ? `D${String(body.channel).slice(1)}` : body.channel, ts });
      }
      if (method === 'conversations.replies' || method === 'conversations.history') {
        if (!body.channel) return reply({ ok: false, error: 'invalid_arguments', response_metadata: { messages: ['[ERROR] missing required field: channel'] } });
        if (method === 'conversations.replies' && !body.ts) return reply({ ok: false, error: 'invalid_arguments', response_metadata: { messages: ['[ERROR] missing required field: ts'] } });
        const failure = channelErrors.get(String(body.channel));
        if (failure) return reply({ ok: false, error: failure });
        return reply(page(method, body, (threads.get(String(body.channel)) ?? []) as { ts: string; thread_ts?: string }[]));
      }
      if (method === 'auth.test') return reply({ ok: true, user_id: 'U0BOT', team_id: 'T0TEAM' });
      if (method === 'conversations.info') {
        const name = channelNames.get(String(body.channel));
        return reply(name ? { ok: true, channel: { id: body.channel, name } } : { ok: false, error: 'channel_not_found' });
      }
      if (method === 'bots.info') {
        const bot = bots.find((b) => b.id === body.bot);
        return reply(bot ? { ok: true, bot } : { ok: false, error: 'bot_not_found' });
      }
      if (method === 'conversations.list') {
        if (body.types !== 'im') return reply({ ok: false, error: 'invalid_types' });
        const start = Number(body.cursor || 0);
        const end = start + Number(body.limit || 100);
        return reply({ ok: true, channels: ims.slice(start, end).map((c) => ({ ...c, is_im: true })), response_metadata: { next_cursor: end < ims.length ? String(end) : '' } });
      }
      if (method === 'users.list') return reply({ ok: true, members: users, response_metadata: { next_cursor: '' } });
      if (method === 'users.info') {
        const user = (users as { id?: string }[]).find((u) => u.id === body.user);
        return reply(user ? { ok: true, user } : { ok: false, error: 'user_not_found' });
      }
      return reply({ ok: true });
    });
  });
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('message', (raw) => {
      try {
        const m = JSON.parse(raw.toString()) as { envelope_id?: string };
        if (m.envelope_id) acked.push(m.envelope_id);
      } catch {
        /* ignore */
      }
    });
    ws.send(JSON.stringify({ type: 'hello', num_connections: 1 }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;

  const waitFor = async (pred: () => boolean, ms = 8000, what = 'condition'): Promise<void> => {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`fake slack: timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  const event = (type: string, team: string, e: Record<string, unknown>): unknown => ({ team_id: team, event: { type, ...e }, type: 'event_callback' });
  return {
    apiBase: `http://127.0.0.1:${port}/api`,
    setChannelName: (channel, name) => void channelNames.set(channel, name),
    calls,
    posts: () => calls.filter((c) => c.method === 'chat.postMessage').map((c) => ({ channel: String(c.body.channel), ...(c.body.thread_ts ? { thread_ts: String(c.body.thread_ts) } : {}), text: String(c.body.text), ts: c.ts ?? '' })),
    reactionsOn: (channel, ts) => {
      const on: string[] = [];
      for (const c of calls) {
        if (c.body.channel !== channel || c.body.timestamp !== ts) continue;
        if (c.method === 'reactions.add' && !on.includes(String(c.body.name))) on.push(String(c.body.name)); // real Slack: already_reacted
        if (c.method === 'reactions.remove') on.splice(on.indexOf(String(c.body.name)), 1);
      }
      return on;
    },
    connections: () => sockets.size,
    opens: () => opens,
    acks: () => [...acked],
    async deliver(payload, opts) {
      const id = `env-${envelope++}`;
      const msg = JSON.stringify({ envelope_id: id, type: 'events_api', accepts_response_payload: false, ...(opts?.retryAttempt ? { retry_attempt: opts.retryAttempt, retry_reason: 'timeout' } : {}), payload });
      for (const s of sockets) s.send(msg);
      await waitFor(() => acked.includes(id), 4000, `ack of ${id}`);
    },
    mention: (m) => event('app_mention', m.team ?? 'T0TEAM', { user: m.user, channel: m.channel, text: m.text, ts: m.ts, ...(m.threadTs ? { thread_ts: m.threadTs } : {}) }),
    channelMessage: (m) => event('message', m.team ?? 'T0TEAM', { user: m.user, channel: m.channel, channel_type: 'channel', text: m.text, ts: m.ts, ...(m.threadTs ? { thread_ts: m.threadTs } : {}), ...m.extra }),
    setBots: (list) => void (bots = list),
    setUsers: (list) => void (users = list),
    setUserIms: (ims, owner) => {
      userIms = ims;
      userOwner = owner;
    },
    setChannelError: (channel, error) => void (error ? channelErrors.set(channel, error) : channelErrors.delete(channel)),
    dm: (m) => event('message', m.team ?? 'T0TEAM', { user: m.user, channel: m.channel, channel_type: 'im', text: m.text, ts: m.ts, ...(m.threadTs ? { thread_ts: m.threadTs } : {}), ...(m.subtype ? { subtype: m.subtype } : {}) }),
    setIms: (list) => void (ims = list),
    setDown(next) {
      down = next;
      if (next) for (const s of sockets) s.terminate();
    },
    disconnect() {
      for (const s of sockets) s.send(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }));
    },
    setThread: (channel, messages) => void threads.set(channel, messages),
    rateLimit: (method, times, after) => void limits.set(method, { left: times, after }),
    failNext: (method, error) => void failures.set(method, error),
    setChannel: (channel, state) => void channels.set(channel, { ...state }),
    setMissingScope: (method, needed) => void (needed ? missingScopes.set(method, needed) : missingScopes.delete(method)),
    waitFor,
    async close() {
      for (const s of sockets) s.terminate();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
