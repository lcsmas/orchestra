// The Slack process's behaviour (#813): an event → the owner check → 👀 → main's `/slack/start` | `/slack/send`; main's reply items
// → one thread post + the reaction swap. Every decision is `shared/slack-core.ts`; main re-checks everything on its side.

import { decideSlackEvent, eventKey, isGroupDmPayload, parseFilLieKey, slackEventFrom, type SlackCoreSettings } from '../shared/slack-core.ts';
import { escapeSlackText } from '../shared/slack-core.ts';
import { sharedTextOf } from '../shared/slack-thread-prompt.ts';
import { routeStartDemande } from '../shared/slack-start-route.ts';
import type { SlackRepoRow } from '../shared/slack-repo.ts';
import { slackErrorText, type SlackApi } from './api.ts';

export interface BotRpc {
  call(route: string, body: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
}

export interface BotDeps {
  rpc: BotRpc;
  api: SlackApi;
  log: (line: string) => void;
}

const SEEN_MAX = 500;
const SPAWN_TIMEOUT_MS = 90_000;

export function createBot(d: BotDeps): { onEvent(payload: unknown): Promise<void>; onReply(msg: unknown): Promise<void>; onMain(msg: unknown): Promise<void> } {
  const seen = new Set<string>();
  let botUserId: string | undefined;

  const react = async (method: 'reactions.add' | 'reactions.remove', name: string, channel: string, ts: string): Promise<void> => {
    const r = await d.api.call(method, { name, channel, timestamp: ts });
    // « already_reacted » / « no_reaction » are the idempotent outcomes; anything else is worth one line (error code only).
    if (!r.ok && r.error !== 'already_reacted' && r.error !== 'no_reaction') d.log(`${method} ${name}: ${r.error ?? 'failed'}`);
  };

  async function onEvent(payload: unknown): Promise<void> {
    // A group DM mention is read out of `message.mpim`, which needs the bot's own id (asked once; without it the message is dropped).
    if (!botUserId && isGroupDmPayload(payload)) {
      const who = await d.api.call('auth.test', {});
      if (who.ok && typeof who.user_id === 'string') botUserId = who.user_id;
      else d.log(`auth.test: ${who.error ?? 'no user_id'}`);
    }
    const ev = slackEventFrom(payload, botUserId);
    if (!ev) return;
    const id = `${ev.channel}:${ev.ts}`;
    if (seen.has(id)) return; // Slack redelivers an unacked envelope; a demande runs once
    seen.add(id);
    if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);

    const s = (await d.rpc.call('/slack/settings', {})) as { ok?: boolean; enabled?: boolean } & Partial<SlackCoreSettings>;
    if (!s?.ok || !s.enabled) return;
    const settings: SlackCoreSettings = { slackUserId: String(s.slackUserId ?? ''), defaultRepo: String(s.defaultRepo ?? '') };
    // Is this thread already linked? Only the owner's events are looked up — the DECISION (and its owner check) is the core's, before anything is sent
    // anywhere, 👀 included.
    let linked = false;
    if (ev.user === settings.slackUserId) {
      const looked = (await d.rpc.call('/slack/lookup', { key: eventKey(ev) })) as { linked?: boolean };
      linked = looked?.linked === true;
    }
    const decision = decideSlackEvent({ ...ev, linked }, settings);
    if (decision.kind === 'ignore') {
      if (decision.reason !== 'not-owner' && decision.reason !== 'not-linked') d.log(`event ignored: ${decision.reason}`);
      return;
    }
    // A colleague's mention runs nothing and earns a private note (#815: only they see it); a colleague's DM gets the note
    // as a plain reply in THEIR DM (#819): their own conversation with the bot, nobody else sees it.
    if (decision.kind === 'ephemeral-note') {
      if (ev.dm) {
        const r = await d.api.call('chat.postMessage', { channel: decision.channel, text: decision.note, unfurl_links: false, unfurl_media: false });
        if (!r.ok) d.log(`chat.postMessage (dm refusal): ${r.error ?? 'failed'}`);
      } else {
        const r = await d.api.call('chat.postEphemeral', { channel: decision.channel, user: decision.user, text: decision.note, ...(decision.threadTs ? { thread_ts: decision.threadTs } : {}) });
        if (!r.ok) d.log(`chat.postEphemeral: ${r.error ?? 'failed'}`);
      }
      return;
    }
    if (decision.kind === 'answer') {
      if (decision.fallbackSend) await react('reactions.add', 'eyes', decision.channel, decision.ts);
      let ans: { ok?: boolean; handled?: boolean; error?: string };
      try {
        ans = (await d.rpc.call('/slack/answer', { key: decision.key, text: decision.text, ts: decision.ts, user: ev.user, fallbackSend: decision.fallbackSend }, SPAWN_TIMEOUT_MS)) as typeof ans;
      } catch (e) {
        ans = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      if (!ans?.ok) {
        d.log(`answer refused: ${String(ans?.error ?? 'unknown').slice(0, 200)}`);
        if (decision.fallbackSend) {
          await react('reactions.remove', 'eyes', decision.channel, decision.ts);
          await react('reactions.add', 'x', decision.channel, decision.ts);
        }
      } else if (ans.handled) await react('reactions.add', 'white_check_mark', decision.channel, decision.ts);
      return;
    }
    await react('reactions.add', 'eyes', decision.channel, decision.ts); // before main answers, or a fast refusal's ❌ could land first
    let res: { ok?: boolean; error?: string };
    if (decision.kind === 'start') {
      // #816: the repo step — the Settings default unless the mention names a registered repo; a refusal is ONE thread reply and no start at all.
      try {
        const out = await routeStartDemande(
          { key: decision.key, ts: decision.ts, text: decision.prompt },
          {
            repos: async () => {
              const r = (await d.rpc.call('/slack/repos', { user: ev.user })) as { ok?: boolean; repos?: SlackRepoRow[]; error?: string };
              if (!r?.ok || !Array.isArray(r.repos)) throw new Error(String(r?.error ?? 'repos unavailable'));
              return r.repos;
            },
            defaultRepo: () => decision.repoPath,
            reply: async (text) => {
              const r = await d.api.call('chat.postMessage', { channel: decision.channel, text: escapeSlackText(text), ...(decision.threadTs ? { thread_ts: decision.threadTs } : {}), unfurl_links: false, unfurl_media: false });
              if (!r.ok) d.log(`chat.postMessage: ${r.error ?? 'failed'}`);
            },
            start: async (req) => {
              const r = (await d.rpc.call('/slack/start', { ...req, user: ev.user }, SPAWN_TIMEOUT_MS)) as { ok?: boolean; id?: string; error?: string };
              return r?.ok && typeof r.id === 'string' ? { ok: true, id: r.id } : { ok: false, error: String(r?.error ?? 'unknown') };
            },
          },
        );
        res = out.kind === 'started' ? { ok: true } : { ok: false, error: out.kind === 'refused' ? out.decision.kind : out.error };
      } catch (e) {
        res = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    } else {
      try {
        res = (await d.rpc.call('/slack/send', { key: decision.key, prompt: decision.prompt, ts: decision.ts, user: ev.user }, SPAWN_TIMEOUT_MS)) as { ok?: boolean; error?: string };
      } catch (e) {
        res = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    }
    if (!res?.ok) {
      d.log(`${decision.kind} refused: ${String(res?.error ?? 'unknown').slice(0, 200)}`);
      await react('reactions.remove', 'eyes', decision.channel, decision.ts);
      await react('reactions.add', 'x', decision.channel, decision.ts);
    }
  }

  async function onReply(msg: unknown): Promise<void> {
    const m = msg as { t?: string; item?: { id?: number; channel?: string; threadTs?: string; text?: string; reaction?: string; reactionTs?: string } };
    const it = m?.item;
    if (m?.t !== 'reply' || !it || typeof it.id !== 'number' || !it.channel || typeof it.text !== 'string') return;
    let ts: string | undefined;
    // Slack hiccups (5xx, ratelimited) for up to ~2 min are ridden out here; past that the item stays unacked and main replays it to the next process.
    for (let attempt = 0; attempt < 6 && !ts; attempt++) {
      const r = await d.api.call('chat.postMessage', {
        channel: it.channel,
        text: it.text,
        ...(it.threadTs ? { thread_ts: it.threadTs } : {}),
        unfurl_links: false,
        unfurl_media: false,
      });
      if (r.ok && typeof r.ts === 'string') ts = r.ts;
      else {
        d.log(`chat.postMessage: ${r.error ?? 'failed'}`);
        await new Promise((res) => setTimeout(res, 2000 * 2 ** attempt));
      }
    }
    if (!ts) return; // left unacked: main replays it to the next process
    if (it.reactionTs && (it.reaction === 'white_check_mark' || it.reaction === 'x')) {
      await react('reactions.remove', 'eyes', it.channel, it.reactionTs);
      await react('reactions.add', it.reaction, it.channel, it.reactionTs);
    }
    for (let i = 0; i < 3; i++) {
      // The post is done: confirm it, or a restart would replay (and double-post) the item.
      if (await d.rpc.call('/slack/replied', { id: it.id, ts }).then(() => true, () => false)) break;
    }
  }

  /** What main pushes on the event stream: a reply to post, or a request to run against Slack and answer (`/slack/response`). */
  async function onMain(msg: unknown): Promise<void> {
    const m = msg as { t?: string; id?: number; op?: string; body?: Record<string, unknown> };
    if (m?.t === 'reply') return onReply(msg);
    if (m?.t !== 'request' || typeof m.id !== 'number') return;
    const respond = (o: Record<string, unknown>): Promise<unknown> => d.rpc.call('/slack/response', { id: m.id, ...o }).catch(() => {});
    if (m.op === 'update-message') {
      // #873: `orchestra slack edit` — chat.update with the SAME bot token that posted the message (Slack lets only the posting token edit it).
      // Main already checked that the ts is one this workspace posted in its own thread; the shape is re-checked here.
      const channel = String(m.body?.channel ?? '');
      const ts = String(m.body?.ts ?? '');
      const text = typeof m.body?.text === 'string' ? m.body.text : '';
      if (!/^[CDG][A-Z0-9]+$/.test(channel) || !/^\d{1,12}\.\d{1,9}$/.test(ts) || !text) return void (await respond({ ok: false, error: 'bad update request' }));
      const sent = { channel, ts, text };
      const r = await d.api.call('chat.update', sent);
      return void (await respond(r.ok ? { ok: true, result: { ts } } : { ok: false, error: slackErrorText('chat.update', r, sent) }));
    }
    if (m.op !== 'read-thread') return void (await respond({ ok: false, error: 'unknown op' }));
    // The thread (or a DM conversation) as plain items — what `orchestra slack read` and the first prompt are built from.
    const where = parseFilLieKey(String(m.body?.key ?? ''));
    if (!where) return void (await respond({ ok: false, error: 'bad key' }));
    const method = where.threadTs ? 'conversations.replies' : 'conversations.history';
    const sent = where.threadTs ? { channel: where.channel, ts: where.threadTs, limit: 200 } : { channel: where.channel, limit: 100 };
    const r = await d.api.call(method, sent);
    if (!r.ok || !Array.isArray(r.messages)) return void (await respond({ ok: false, error: slackErrorText(method, r, sent) }));
    const items = (r.messages as { ts?: unknown; user?: unknown; bot_id?: unknown; text?: unknown }[])
      .filter((x) => typeof x.ts === 'string')
      .map((x) => ({ ts: x.ts as string, ...(typeof x.user === 'string' ? { user: x.user } : {}), ...(typeof x.bot_id === 'string' ? { bot_id: x.bot_id } : {}), text: typeof x.text === 'string' ? x.text : '', ...(sharedTextOf(x) ? { shared: sharedTextOf(x) } : {}) }));
    if (!where.threadTs) items.sort((a, b) => Number(a.ts) - Number(b.ts)); // history is newest-first
    await respond({ ok: true, result: items });
  }

  return { onEvent, onReply, onMain };
}
