// The Slack process's behaviour (#813): an event → the owner check → 👀 → main's `/slack/start` | `/slack/send`; main's reply items
// → one thread post + the reaction swap. Every decision is `shared/slack-core.ts`; main re-checks everything on its side.

import { decideSlackEvent, eventKey, isGroupDmPayload, mentionName, parseLinkedThreadKey, removeBotMention, renderMentions, slackEventFrom, SLACK_MENTION, stripMentions, type SlackCoreSettings, type SlackDecision } from '../shared/slack-core.ts';
import { escapeSlackText } from '../shared/slack-core.ts';
import { slackTextOf } from '../shared/slack-blocks-text.ts';
import { isSlackTs, sharedTextOf } from '../shared/slack-thread-prompt.ts';
import { slackDmMessageFrom, slackListenedMessageFrom, slackUserLabel, type SlackDirectoryUser, type SlackListenedMessage } from '../shared/slack-listening.ts';
import { routeStartSlackRequest } from '../shared/slack-start-route.ts';
import type { SlackRepoRow } from '../shared/slack-repo.ts';
import { slackErrorText, type SlackApi } from './api.ts';
import { readPrivateSince, readSlackSince, SlackReadError } from './history.ts';
import { ensurePlaceReadable } from './place-access.ts';
import { createPrivateAccess, isUserTokenDead } from './private.ts';

export interface BotRpc {
  call(route: string, body: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
}

export interface BotDeps {
  rpc: BotRpc;
  api: SlackApi;
  log: (line: string) => void;
  /** #1082: a user token is set, and whose direct messages it may read. */
  private?: { userToken: boolean; ownerId: string };
  /** How long a demande or a thread read waits for names and the bot's own id (tests shorten it). */
  nameWaitMs?: number;
}

const SEEN_MAX = 500;
const SPAWN_TIMEOUT_MS = 90_000;
/** A live direct message is asked about again this many times after a transient failure. */
const PRIVATE_TRIES = 3;
/** `users.list` pages of 200: enough for any team, bounded. */
const USER_PAGES_MAX = 50;
/** The people are listed again for an unknown id at most this often. */
const PEOPLE_RETRY_MS = 10 * 60_000;
const NAME_WAIT_MS = 2_000;
const MENTION = /<@([UW][A-Z0-9]+)>/g;
const mentionedIds = (text: string): string[] => [...text.matchAll(SLACK_MENTION)].map((m) => m[1]);

/** The bot's user id as the event itself names it (`authorizations`): the fallback while `auth.test` has not answered. */
function authorizedBot(payload: unknown): string | undefined {
  const list = (payload as { authorizations?: unknown } | null)?.authorizations;
  const hit = Array.isArray(list) ? (list as { user_id?: unknown; is_bot?: unknown }[]).find((a) => a?.is_bot === true) : undefined;
  return typeof hit?.user_id === 'string' ? hit.user_id : undefined;
}

/** #1140: a held message the owner picked « nouvelle demande » for. */
interface HeldStart {
  key: string;
  channel: string;
  ts: string;
  prompt: string;
}

export function createBot(d: BotDeps): { start(): Promise<void>; onEvent(payload: unknown): Promise<void>; onReply(msg: unknown): Promise<void>; onMain(msg: unknown): Promise<void> } {
  const seen = new Set<string>();
  let botUserId: string | undefined;
  let teamId: string | undefined;
  /** Asked only when something needs it, and again while unknown. */
  async function knowBot(): Promise<void> {
    if (botUserId) return;
    const who = await d.api.call('auth.test', {});
    if (who.ok && typeof who.user_id === 'string') botUserId = who.user_id;
    else d.log(`auth.test: ${who.error ?? 'no user_id'}`);
  }

  /** `p`, or nothing after the bound: a demande is never failed or held back by a lookup. */
  async function soon(p: Promise<unknown>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([p.catch((e) => d.log(`lookup failed: ${e instanceof Error ? e.message : String(e)}`)), new Promise<void>((r) => (timer = setTimeout(r, d.nameWaitMs ?? NAME_WAIT_MS)))]);
    clearTimeout(timer);
  }

  /** #1080: the owner's direct conversation with the bot, once found (the id is stable; a failed lookup is asked again). */
  let botDm: { owner: string; channel: string } | undefined;

  async function botDmChannel(owner: string): Promise<string | undefined> {
    if (botDm?.owner === owner) return botDm.channel;
    let cursor = '';
    for (let page = 0; page < USER_PAGES_MAX; page++) {
      const sent = { types: 'im', limit: 200, ...(cursor ? { cursor } : {}) };
      const r = await d.api.call('conversations.list', sent);
      if (!r.ok || !Array.isArray(r.channels)) {
        d.log(slackErrorText('conversations.list', r, sent));
        return undefined;
      }
      const hit = (r.channels as { id?: unknown; user?: unknown }[]).find((c) => c.user === owner && typeof c.id === 'string');
      if (hit) {
        botDm = { owner, channel: hit.id as string };
        return botDm.channel;
      }
      cursor = String((r.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor ?? '');
      if (!cursor) break;
    }
    d.log('conversations.list: no direct conversation with the owner — direct messages are ignored');
    return undefined;
  }

  /** #1075: `channel:ts` → did an écoute take it? (a redelivery, or the `app_mention` + `message` pair of one message, is offered once) */
  const offered = new Map<string, Promise<void>>();

  const react = async (method: 'reactions.add' | 'reactions.remove', name: string, channel: string, ts: string): Promise<void> => {
    const r = await d.api.call(method, { name, channel, timestamp: ts });
    // « already_reacted » / « no_reaction » are the idempotent outcomes; anything else is worth one line (error code only).
    if (!r.ok && r.error !== 'already_reacted' && r.error !== 'no_reaction') d.log(`${method} ${name}: ${r.error ?? 'failed'}`);
  };

  /** #1076: a bot posting under a custom name sends its bot id only; an awaited bot user is found through `bots.info` (asked once per bot). */
  const botUsers = new Map<string, string>();
  async function withBotUser<T extends { user: string; botId?: string }>(m: T, patient = false): Promise<T> {
    if (!m.user.startsWith('B')) return m;
    let user = botUsers.get(m.user);
    if (user === undefined) {
      const r = await d.api.call('bots.info', { bot: m.user }, { patient });
      const id = (r.bot as { user_id?: unknown } | undefined)?.user_id;
      user = typeof id === 'string' ? id : '';
      if (r.ok || r.error === 'bot_not_found') botUsers.set(m.user, user);
      // #1077: a re-read (`patient`) fails so the place is read again; a missing scope would never clear and passes on as live does.
      else if (patient && r.error !== 'missing_scope') throw new Error(slackErrorText('bots.info', r, { bot: m.user }));
      else d.log(`bots.info: ${r.error ?? 'failed'}`);
    }
    return user ? { ...m, user, botId: m.user } : m;
  }

  /** The team's people; a string = why Slack refused. */
  async function listUsers(): Promise<SlackDirectoryUser[] | string> {
    const users: SlackDirectoryUser[] = [];
    let cursor = '';
    for (let page = 0; page < USER_PAGES_MAX; page++) {
      const sent = { limit: 200, ...(cursor ? { cursor } : {}) };
      const r = await d.api.call('users.list', sent);
      if (!r.ok || !Array.isArray(r.members)) return slackErrorText('users.list', r, sent);
      for (const u of r.members as { id?: unknown; name?: unknown; real_name?: unknown; deleted?: unknown; profile?: { display_name?: unknown; real_name?: unknown; bot_id?: unknown } }[]) {
        if (typeof u.id !== 'string') continue;
        const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
        users.push({ id: u.id, name: str(u.name), realName: str(u.profile?.real_name) ?? str(u.real_name), displayName: str(u.profile?.display_name), ...(str(u.profile?.bot_id) ? { botId: str(u.profile?.bot_id) } : {}), ...(u.deleted === true ? { deleted: true } : {}) });
      }
      cursor = String((r.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor ?? '');
      if (!cursor) break;
    }
    for (const u of users) people.set(u.id, slackUserLabel(u).replace(/[<>|]/g, ''));
    return users;
  }

  /** Names for the mentions of a message. Never waited for: a late message would fall behind the écoute's delivery floor. */
  const people = new Map<string, string>();
  let peopleAskedAt = 0;
  /** Only for a message an écoute took or reads again: one that wakes nobody causes no Slack call. */
  function learnPeople(text: string): void {
    if (![...text.matchAll(MENTION)].some((m) => !people.has(m[1])) || Date.now() - peopleAskedAt < PEOPLE_RETRY_MS) return;
    peopleAskedAt = Date.now();
    void listUsers().then((r) => typeof r === 'string' && d.log(r), () => {});
  }

  /** The names of these people, asked one by one for those not known yet. */
  async function learnNames(ids: string[]): Promise<void> {
    const unknown = [...new Set(ids)].filter((id) => !people.has(id));
    if (!unknown.length) return;
    await soon(
      Promise.all(
        unknown.map(async (id) => {
          const r = await d.api.call('users.info', { user: id });
          const u = r.user as { name?: unknown; real_name?: unknown; profile?: { display_name?: unknown; real_name?: unknown } } | undefined;
          if (!r.ok || !u) return d.log(`users.info: ${r.error ?? 'no user'}`);
          const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
          const label = slackUserLabel({ id, name: str(u.name), realName: str(u.profile?.real_name) ?? str(u.real_name), displayName: str(u.profile?.display_name) });
          if (label !== id) people.set(id, label.replace(/[<>|]/g, ''));
        }),
      ),
    );
  }

  /** A text of the owner's as the agent reads it: each mention with the person's name. */
  async function readable(text: string): Promise<string> {
    await learnNames(mentionedIds(text));
    return renderMentions(text, people);
  }

  /** `<@U1>` → `<@U1|Name>`, Slack's own labelled form. */
  const withNames = <T extends { text: string }>(m: T): T => ({
    ...m,
    text: m.text.replace(MENTION, (all, id: string) => (people.get(id) ? `<@${id}|${people.get(id)}>` : all)),
  });

  const access = createPrivateAccess({
    api: d.api,
    userToken: d.private?.userToken === true,
    ownerId: d.private?.ownerId ?? '',
    changed: (c) => d.rpc.call('/slack/dm', { ...c }).catch(() => {}),
  });

  /** #1082: a direct message reaches main only when an écoute awaits its author AND it is the owner's conversation with them. Anything
   *  else is dropped here: never sent, stored or logged. No reaction, ever. */
  async function offerPrivate(m: SlackListenedMessage): Promise<void> {
    const id = `${m.channel}:${m.ts}`;
    for (let attempt = 1; attempt <= PRIVATE_TRIES; attempt++) {
      try {
        const a = (await d.rpc.call('/slack/awaited', {})) as { ok?: boolean; ownerId?: string; ids?: string[] };
        if (!a?.ok || m.user === a.ownerId) return;
        const heard = await withBotUser(m);
        if (!a.ids?.some((x) => x === heard.user || x === heard.botId)) return;
        const c = await access.coverage();
        if (c.unchecked) throw new Error(c.reason);
        if (!c.covered) return;
        if ((await access.peerOf(heard.channel)) !== heard.user) return;
        if (offered.has(id)) return;
        offered.set(id, Promise.resolve());
        if (offered.size > SEEN_MAX) offered.delete(offered.keys().next().value as string);
        await d.rpc.call('/slack/ecoute', { ...withNames(heard) }).catch((e) => {
          offered.delete(id);
          throw e;
        });
        return;
      } catch (e) {
        if (e instanceof SlackReadError && isUserTokenDead(e.code)) return access.lost(e.code);
        d.log(`private message offer failed: ${e instanceof Error ? e.message : String(e)}`);
        if (attempt < PRIVATE_TRIES) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
  }
  let privateChain: Promise<void> = Promise.resolve();

  /** #1082: what the awaited people wrote the owner since each floor. The owner's own lines stay in this process. */
  async function readPrivate(team: string, people: { user: string; oldest: string }[]): Promise<SlackListenedMessage[]> {
    if (!people.length) return [];
    const coverage = await access.coverage();
    if (coverage.unchecked) throw new Error(coverage.reason); // read again later, not taken as read
    if (!coverage.covered) return [];
    const out: SlackListenedMessage[] = [];
    try {
      // A bot awaited by its bot id (`B…`) writes under its bot user in a conversation.
      const floors = new Map<string, string>();
      for (const p of people) floors.set((await withBotUser({ user: p.user }, true)).user, p.oldest);
      for (const c of await access.conversationsWith(new Set(floors.keys()))) {
        for (const r of await readPrivateSince(d.api, c.channel, floors.get(c.user)!)) {
          const heard = slackDmMessageFrom({ team_id: team, event: { ...r, type: 'message', channel: c.channel, channel_type: 'im' } });
          if (!heard) continue;
          const named = await withBotUser(heard, true);
          if (named.user === c.user) out.push(named);
        }
      }
    } catch (e) {
      if (!(e instanceof SlackReadError && isUserTokenDead(e.code))) throw e;
      access.lost(e.code); // the channel places are still read
    }
    return out;
  }

  /** #1075: every message the bot sees is offered to main's écoutes (main decides who it wakes); one an écoute takes gets 👀. */
  function offerToSlackListenings(payload: unknown): Promise<void> {
    const m = slackListenedMessageFrom(payload);
    if (!m) return Promise.resolve();
    const id = `${m.channel}:${m.ts}`;
    let done = offered.get(id);
    if (!done) {
      done = withBotUser(m).then((heard) => d.rpc.call('/slack/ecoute', { ...withNames(heard) })).then(
        async (r) => {
          if ((r as { taken?: boolean } | undefined)?.taken !== true) return;
          learnPeople(m.text);
          await react('reactions.add', 'eyes', m.channel, m.ts);
        },
        (e) => {
          offered.delete(id); // main did not answer: a redelivery asks again
          d.log(`écoute offer failed: ${e instanceof Error ? e.message : String(e)}`);
        },
      );
      offered.set(id, done);
      if (offered.size > SEEN_MAX) offered.delete(offered.keys().next().value as string);
    }
    return done;
  }

  async function onEvent(payload: unknown): Promise<void> {
    await offerToSlackListenings(payload);
    const direct = slackDmMessageFrom(payload);
    // In arrival order, beside the demande path: no reaction waits on it.
    if (direct && d.private?.userToken) privateChain = privateChain.then(() => offerPrivate(direct)).catch(() => {});
    // A group DM mention is read out of `message.mpim`, which needs the bot's own id (asked once; without it the message is dropped).
    if (!botUserId && isGroupDmPayload(payload)) await knowBot();
    const ev = slackEventFrom(payload, botUserId ?? authorizedBot(payload));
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
    let held = false;
    if (ev.dm && ev.user === settings.slackUserId) settings.botDmChannel = await botDmChannel(ev.user);
    // #1080: nothing of another direct conversation (its ids included) leaves this process.
    if (ev.user === settings.slackUserId && (!ev.dm || ev.channel === settings.botDmChannel)) {
      const looked = (await d.rpc.call('/slack/lookup', { key: eventKey(ev) })) as { linked?: boolean; listener?: boolean; held?: boolean };
      held = looked?.held === true;
      // #1078: a MENTION in a thread one workspace listens to is a later demande of it (main links the thread); a plain message is not.
      linked = looked?.linked === true || (looked?.listener === true && !ev.plain && !ev.dm);
      // Which mention is the bot's own address. Still unknown after this ⇒ every mention stays in the request.
      if (!botUserId && !authorizedBot(payload)) await soon(knowBot());
      settings.botUserId = botUserId ?? authorizedBot(payload);
      if (!settings.botUserId) d.log('the bot user id is unknown: its own mention stays in the request');
    }
    // #1140: a plain reply under a held mention is the choice (the core would drop it: the thread is linked to nothing).
    if (held && ev.plain && ev.user === settings.slackUserId) {
      const r = await hold(ev.user, { key: eventKey(ev), channel: ev.channel, ts: ev.ts, prompt: await readable(stripMentions(ev.text, settings.botUserId)) }, true, '');
      return typeof r === 'object' ? startHeld(ev.user, settings, r) : undefined;
    }
    const decision = decideSlackEvent({ ...ev, linked }, settings);
    if (decision.kind === 'ignore') {
      // not-bot-dm: the owner's own conversations with others — dropped without a line.
      if (decision.reason !== 'not-owner' && decision.reason !== 'not-linked' && decision.reason !== 'not-bot-dm') d.log(`event ignored: ${decision.reason}`);
      return;
    }
    // Names are asked only for what is acted on.
    if (decision.kind === 'answer') decision.text = await readable(decision.text);
    else decision.prompt = await readable(decision.prompt);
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
    // #1140: a message that would start a demande is first offered to main — held while a sent wait is open, or read as the choice.
    if (decision.kind === 'start') {
      const r = await hold(ev.user, decision, ev.threadTs !== undefined, await readable(sharedTextOf((payload as { event?: unknown }).event)));
      if (r !== 'start') return r === undefined ? undefined : startHeld(ev.user, settings, r);
    }
    return startSlackRequest(ev.user, decision);
  }

  /** #1140: « nouvelle demande »: the held message starts, in ITS thread — the choice may have been written in the list's. */
  function startHeld(user: string, settings: SlackCoreSettings, h: HeldStart): Promise<void> {
    return startSlackRequest(user, { kind: 'start', key: h.key, channel: h.channel, threadTs: h.ts, ts: h.ts, prompt: h.prompt, repoPath: settings.defaultRepo });
  }

  /** `'start'` = nothing holds it, go on as today; an object = the held message the owner picked « nouvelle demande » for; undefined = done. */
  async function hold(user: string, m: { key: string; channel: string; ts: string; prompt: string }, threaded: boolean, shared: string): Promise<'start' | HeldStart | undefined> {
    let r: { ok?: boolean; taken?: boolean; picked?: string; start?: { key?: unknown; channel?: unknown; ts?: unknown; text?: unknown }; error?: string };
    try {
      r = (await d.rpc.call('/slack/hold', { user, key: m.key, ts: m.ts, prompt: m.prompt, threaded, ...(shared ? { shared } : {}) }, SPAWN_TIMEOUT_MS)) as typeof r;
    } catch (e) {
      r = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    if (!r?.ok) {
      // Fail closed: a message main could not judge starts nothing.
      d.log(`hold refused: ${String(r?.error ?? 'unknown').slice(0, 200)}`);
      await react('reactions.add', 'x', m.channel, m.ts);
      return undefined;
    }
    if (!r.taken) return 'start';
    if (r.picked) await react('reactions.add', 'white_check_mark', m.channel, m.ts); // on the choice itself
    const s = r.picked === 'new' ? r.start : undefined;
    return typeof s?.key === 'string' && typeof s.channel === 'string' && typeof s.ts === 'string' && typeof s.text === 'string' ? { key: s.key, channel: s.channel, ts: s.ts, prompt: s.text } : undefined;
  }

  /** The demande itself: the repo step and the start, or the send into a linked thread. */
  async function startSlackRequest(user: string, decision: Extract<SlackDecision, { kind: 'start' | 'send' }>): Promise<void> {
    await react('reactions.add', 'eyes', decision.channel, decision.ts); // before main answers, or a fast refusal's ❌ could land first
    let res: { ok?: boolean; error?: string };
    if (decision.kind === 'start') {
      // #816: the repo step — the Settings default unless the mention names a registered repo; a refusal is ONE thread reply and no start at all.
      // #1047: a demande that never reaches `/slack/start` is still a refused (or failed) one — main is told.
      let asked = false;
      let broke = false;
      try {
        const out = await routeStartSlackRequest(
          { key: decision.key, ts: decision.ts, text: decision.prompt },
          {
            repos: async () => {
              const r = (await d.rpc.call('/slack/repos', { user })) as { ok?: boolean; repos?: SlackRepoRow[]; error?: string };
              if (!r?.ok || !Array.isArray(r.repos)) throw new Error(String(r?.error ?? 'repos unavailable'));
              return r.repos;
            },
            defaultRepo: () => decision.repoPath,
            reply: async (text) => {
              const r = await d.api.call('chat.postMessage', { channel: decision.channel, text: escapeSlackText(text), ...(decision.threadTs ? { thread_ts: decision.threadTs } : {}), unfurl_links: false, unfurl_media: false });
              if (!r.ok) d.log(`chat.postMessage: ${r.error ?? 'failed'}`);
            },
            start: async (req) => {
              asked = true;
              const r = (await d.rpc.call('/slack/start', { ...req, user }, SPAWN_TIMEOUT_MS)) as { ok?: boolean; id?: string; error?: string };
              return r?.ok && typeof r.id === 'string' ? { ok: true, id: r.id } : { ok: false, error: String(r?.error ?? 'unknown') };
            },
          },
        );
        res = out.kind === 'started' ? { ok: true } : { ok: false, error: out.kind === 'refused' ? out.decision.kind : out.error };
      } catch (e) {
        broke = true;
        res = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      if (!asked) await d.rpc.call('/slack/refused', { user, key: decision.key, failed: broke }).catch(() => {});
    } else {
      try {
        res = (await d.rpc.call('/slack/send', { key: decision.key, prompt: decision.prompt, ts: decision.ts, user }, SPAWN_TIMEOUT_MS)) as { ok?: boolean; error?: string };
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
    for (let i = 0; i < 3; i++) {
      // The post is done: confirm it at once, or a restart would replay (and double-post) the item.
      if (await d.rpc.call('/slack/replied', { id: it.id, ts }).then(() => true, () => false)) break;
    }
    if (it.reactionTs && (it.reaction === 'white_check_mark' || it.reaction === 'x')) {
      await react('reactions.remove', 'eyes', it.channel, it.reactionTs);
      await react('reactions.add', it.reaction, it.channel, it.reactionTs);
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
    if (m.op === 'post-owner-thread') {
      // #1081: the root of a question thread. `channel` = the owner's member id, so Slack posts in the bot's direct message with them.
      const user = String(m.body?.user ?? '');
      const text = typeof m.body?.text === 'string' ? m.body.text : '';
      if (!/^[UW][A-Z0-9]+$/.test(user) || !text) return void (await respond({ ok: false, error: 'bad post request' }));
      if (!teamId) {
        const who = await d.api.call('auth.test', {}); // before the post: a failure then leaves no thread behind
        if (!who.ok || typeof who.team_id !== 'string') return void (await respond({ ok: false, error: `auth.test: ${who.error ?? 'no team_id'}` }));
        teamId = who.team_id;
      }
      // #1138: `threadTs` = a later message of one of those threads.
      const threadTs = typeof m.body?.threadTs === 'string' ? m.body.threadTs : '';
      const sent = { channel: user, text, ...(threadTs ? { thread_ts: threadTs } : {}), unfurl_links: false, unfurl_media: false };
      const r = await d.api.call('chat.postMessage', sent);
      return void (await respond(r.ok && typeof r.channel === 'string' && typeof r.ts === 'string' ? { ok: true, result: { team: teamId, channel: r.channel, ts: r.ts } } : { ok: false, error: slackErrorText('chat.postMessage', r, sent) }));
    }
    if (m.op === 'channel-name') {
      // #1079: the écoute views name the place « #channel ».
      const channel = String(m.body?.channel ?? '');
      if (!/^[CG][A-Z0-9]+$/.test(channel)) return void (await respond({ ok: false, error: 'bad channel' }));
      const sent = { channel };
      const r = await d.api.call('conversations.info', sent);
      const name = (r.channel as { name?: unknown } | undefined)?.name;
      return void (await respond(r.ok && typeof name === 'string' ? { ok: true, result: name } : { ok: false, error: slackErrorText('conversations.info', r, sent) }));
    }
    if (m.op === 'check-thread') {
      // #1075/#1076: can the bot hear this channel (joining a public one) and, for a thread, read it? Its answer says who « the bot » is
      // and which team the events will name.
      const channel = String(m.body?.channel ?? '');
      const ts = typeof m.body?.ts === 'string' ? m.body.ts : ''; // absent = the whole channel
      const access = await ensurePlaceReadable(d.api, channel);
      if (!access.ok) return void (await respond({ ok: true, result: { error: access.error, method: access.method, needed: access.needed } }));
      if (ts) {
        const r = await d.api.call('conversations.replies', { channel, ts, limit: 1 });
        if (!r.ok) return void (await respond({ ok: true, result: { error: String(r.error ?? 'failed'), method: 'conversations.replies', needed: r.needed } }));
      }
      const who = await d.api.call('auth.test', {});
      if (!who.ok) return void (await respond({ ok: true, result: { error: String(who.error ?? 'failed'), method: 'auth.test' } }));
      if (typeof who.user_id === 'string') botUserId = who.user_id;
      return void (await respond({ ok: true, result: { team: who.team_id, botUserId: who.user_id } }));
    }
    if (m.op === 'list-users') {
      // #1075: the team's people, for « await <name> ».
      const users = await listUsers();
      if (typeof users === 'string') return void (await respond({ ok: false, error: users }));
      // #1076: an awaited bot given by its bot id that no user carries (an incoming webhook) is asked by itself.
      for (const bot of Array.isArray(m.body?.bots) ? m.body.bots.map(String) : []) {
        if (users.some((u) => u.botId === bot)) continue;
        const r = await d.api.call('bots.info', { bot });
        const name = (r.bot as { name?: unknown } | undefined)?.name;
        if (r.ok) users.push({ id: bot, botId: bot, ...(typeof name === 'string' ? { name } : {}) });
        else if (r.error !== 'bot_not_found') return void (await respond({ ok: false, error: slackErrorText('bots.info', r, { bot }) }));
      }
      return void (await respond({ ok: true, result: users }));
    }
    if (m.op === 'read-since') {
      // #1077: what a listened place received since `oldest`, read as the live events would have offered it.
      const [team, channel, oldest] = [String(m.body?.team ?? ''), String(m.body?.channel ?? ''), String(m.body?.oldest ?? '')];
      const threadTs = m.body?.threadTs === undefined ? undefined : String(m.body.threadTs);
      if (!/^[CDG][A-Z0-9]+$/.test(channel) || !isSlackTs(oldest) || (threadTs !== undefined && !isSlackTs(threadTs))) return void (await respond({ ok: false, error: 'bad read request' }));
      // #1082: the listened place and the private conversations are read apart: one that cannot be read must not hold back the other.
      const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
      const messages: SlackListenedMessage[] = [];
      const failed: { channel?: string; private?: string } = {};
      if (m.body?.channelRead !== true) {
        try {
          const read: SlackListenedMessage[] = []; // all or nothing: history comes newest first
          for (const r of await readSlackSince(d.api, { channel, oldest, ...(threadTs ? { threadTs } : {}) })) {
            const heard = slackListenedMessageFrom({ team_id: team, event: { ...r, type: 'message', channel } });
            if (heard) read.push(await withBotUser(heard, true)); // one at a time: `bots.info` is asked once per bot
          }
          messages.push(...read);
        } catch (e) {
          failed.channel = why(e);
        }
      }
      try {
        const people = (Array.isArray(m.body?.dm) ? (m.body.dm as { user?: unknown; oldest?: unknown }[]) : []).flatMap((p) => (typeof p.user === 'string' && typeof p.oldest === 'string' && isSlackTs(p.oldest) ? [{ user: p.user, oldest: p.oldest }] : []));
        messages.push(...(await readPrivate(team, people)));
        await knowBot();
      } catch (e) {
        failed.private = why(e);
      }
      learnPeople(messages.map((x) => x.text).join(' '));
      return void (await respond({ ok: true, result: { messages: messages.map(withNames), failed, ...(botUserId ? { botUserId } : {}) } }));
    }
    if (m.op === 'eyes') {
      const [channel, ts, swap] = [String(m.body?.channel ?? ''), String(m.body?.ts ?? ''), m.body?.swap];
      // #1140 `swap`: the 👀 of a held message comes off again (`none`), or becomes ✅ when its answer was taken at once.
      if (swap !== undefined) {
        await react('reactions.remove', 'eyes', channel, ts);
        if (swap === 'white_check_mark') await react('reactions.add', swap, channel, ts);
      } else await react('reactions.add', 'eyes', channel, ts); // #1077: a message read again woke someone
      return void (await respond({ ok: true }));
    }
    if (m.op !== 'read-thread') return void (await respond({ ok: false, error: 'unknown op' }));
    // The thread (or a DM conversation) as plain items — what `orchestra slack read` and the first prompt are built from.
    const where = parseLinkedThreadKey(String(m.body?.key ?? ''));
    if (!where) return void (await respond({ ok: false, error: 'bad key' }));
    const method = where.threadTs ? 'conversations.replies' : 'conversations.history';
    const sent = where.threadTs ? { channel: where.channel, ts: where.threadTs, limit: 200 } : { channel: where.channel, limit: 100 };
    const r = await d.api.call(method, sent);
    if (!r.ok || !Array.isArray(r.messages)) return void (await respond({ ok: false, error: slackErrorText(method, r, sent) }));
    const raw = (r.messages as { ts?: unknown; user?: unknown; bot_id?: unknown; text?: unknown }[])
      .filter((x) => typeof x.ts === 'string')
      .map((x) => ({ ts: x.ts as string, ...(typeof x.user === 'string' ? { user: x.user } : {}), ...(typeof x.bot_id === 'string' ? { bot_id: x.bot_id } : {}), text: slackTextOf(x), shared: sharedTextOf(x) }));
    // Mentions and authors read as names, as in the request.
    await Promise.all([soon(knowBot()), learnNames(raw.flatMap((x) => [...mentionedIds(x.text), ...mentionedIds(x.shared), ...(x.user ? [x.user] : [])]))]);
    const named = (text: string): string => renderMentions(removeBotMention(text, botUserId), people);
    const items = raw.map(({ shared, ...x }) => {
      const name = mentionName(x.user ? people.get(x.user) : undefined);
      return { ...x, text: named(x.text).trim(), ...(name ? { name } : {}), ...(shared ? { shared: named(shared) } : {}) };
    });
    if (!where.threadTs) items.sort((a, b) => Number(a.ts) - Number(b.ts)); // history is newest-first
    await respond({ ok: true, result: items });
  }

  /** Tells main whether direct messages are covered — before the socket opens, and at each connection while the token is unchecked. */
  async function start(): Promise<void> {
    const c = await access.coverage();
    if (!c.unchecked) await d.rpc.call('/slack/dm', { ...c }).catch(() => {});
  }

  return { start, onEvent, onReply, onMain };
}
