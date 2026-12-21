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
  /** Which token authorised the call (`bot` | `app` | `none` | `wrong`). */
  as: 'bot' | 'app' | 'none' | 'wrong';
}

export interface FakeSlack {
  /** `http://127.0.0.1:<port>/api` — hand it to the process as the Web API base. */
  apiBase: string;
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
  setThread: (channel: string, messages: { ts: string; user?: string; bot_id?: string; text: string; attachments?: unknown[] }[]) => void;
  mention: (m: { user: string; channel: string; text: string; ts: string; threadTs?: string; team?: string }) => unknown;
  dm: (m: { user: string; channel: string; text: string; ts: string; team?: string }) => unknown;
  /** Slack asks the client to reconnect. */
  disconnect: () => void;
  waitFor: (pred: () => boolean, ms?: number, what?: string) => Promise<void>;
  close: () => Promise<void>;
}

export async function startFakeSlack(tokens: { bot: string; app: string }): Promise<FakeSlack> {
  const calls: FakeSlackCall[] = [];
  const sockets = new Set<WebSocket>();
  const acked: string[] = [];
  let opens = 0;
  const threads = new Map<string, unknown[]>();
  let nextTs = 1_700_000_000;
  let envelope = 1;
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
      const as = auth === tokens.bot ? 'bot' : auth === tokens.app ? 'app' : auth ? 'wrong' : 'none';
      calls.push({ method, body, as });
      const reply = (o: Record<string, unknown>): void => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(o));
      };
      if (method === 'apps.connections.open') {
        opens++;
        if (as !== 'app') return reply({ ok: false, error: 'invalid_auth' });
        return reply({ ok: true, url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/ws` });
      }
      if (as !== 'bot') return reply({ ok: false, error: 'invalid_auth' });
      if (method === 'chat.update') return reply(body.channel && body.ts && body.text ? { ok: true, channel: body.channel, ts: body.ts, text: body.text } : { ok: false, error: 'invalid_arguments' });
      if (method === 'chat.postMessage') return reply({ ok: true, channel: body.channel, ts: `${nextTs++}.000100` });
      if (method === 'conversations.replies' || method === 'conversations.history') {
        if (!body.channel) return reply({ ok: false, error: 'invalid_arguments', response_metadata: { messages: ['[ERROR] missing required field: channel'] } });
        if (method === 'conversations.replies' && !body.ts) return reply({ ok: false, error: 'invalid_arguments', response_metadata: { messages: ['[ERROR] missing required field: ts'] } });
        return reply({ ok: true, messages: threads.get(String(body.channel)) ?? [] });
      }
      if (method === 'auth.test') return reply({ ok: true, user_id: 'U0BOT' });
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
    calls,
    posts: () => calls.filter((c) => c.method === 'chat.postMessage').map((c) => ({ channel: String(c.body.channel), ...(c.body.thread_ts ? { thread_ts: String(c.body.thread_ts) } : {}), text: String(c.body.text), ts: '' })),
    reactionsOn: (channel, ts) => {
      const on: string[] = [];
      for (const c of calls) {
        if (c.body.channel !== channel || c.body.timestamp !== ts) continue;
        if (c.method === 'reactions.add') on.push(String(c.body.name));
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
    dm: (m) => event('message', m.team ?? 'T0TEAM', { user: m.user, channel: m.channel, channel_type: 'im', text: m.text, ts: m.ts }),
    disconnect() {
      for (const s of sockets) s.send(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }));
    },
    setThread: (channel, messages) => void threads.set(channel, messages),
    waitFor,
    async close() {
      for (const s of sockets) s.terminate();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
