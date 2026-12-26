// Bot slack — main's operations (#813). Served ONLY on the private fd-3 channel main hands the Slack process (never the hooks socket
// every local agent can reach: `/slack/start` and `/slack/send` run a prompt in bypassPermissions with the human's origin). Main
// RE-CHECKS everything the process sends — the owner, the shape, the registered repo — it never trusts the process's decision.
// Electron-free (every effect is injected) so `node --test` drives the real guards, the real fil lié table and the real Slack process.

import { parseLinkedThreadKey, linkedThreadKeyOf, formatSlackReply, formatSlackFollowUp } from '../shared/slack-core.ts';
import { formatSlackOwnerThread, SLACK_ANSWERED_IN_ORCHESTRA_NOTE } from '../shared/slack-question.ts';
import { OWNER_POST_RETRY_MS, type OwnerThread } from './slack-question.ts';
import type { SlackWaitReply } from './slack-wait.ts';
import type { SlackBotHealth, SlackBotSettings, SlackDmCoverage } from '../shared/slack-bot.ts';
import { checkSlackStartRepo, type SlackRepoRow } from '../shared/slack-repo.ts';
import { findLinkedThreadByWorkspace, linkedThreadKeysOfWorkspace, questionKeysOfWorkspace, pendingSlackRequests, recordLinkedThread, resolveLinkedThread, setLinkedThreadReply, setPendingSlackRequests, recordAgentPostedTs, setStoredAgentPosts, storedAgentPosts, agentPostedKeys, type PendingSlackRequest } from './slack-linked-thread.ts';
import { resolveSlackPlace, slackPlaceAllowed, type SlackPlace } from '../shared/slack-place.ts';
import { configureContinueLinkedThread, continueLinkedThread, type ThreadItem, type WorkspaceState } from './slack-continue.ts';
import { matchSlackListenings, parseSlackListeningPrompt, slackPrivatePlace, type SlackListening, type SlackListenedMessage } from '../shared/slack-listening.ts';
import { slackMessageLink } from '../shared/slack-listening-channel.ts';
import { closeSlackListening, listSlackListenings } from './slack-listening.ts';
import { wakeSlackListening } from './slack-listening-turn.ts';
import { isSlackTs } from '../shared/slack-thread-prompt.ts';
import type { RpcHandlers } from '../shared/acces-mobile-rpc.ts';
import { countRemote, recordRemoteUse } from './feature-remote.ts';
import { createSlackListeningCatchup } from './slack-listening-catchup.ts';
import { formatSlackHeldChoices, formatSlackHeldChoicesShared, formatSlackHeldHint, parseSlackHeldChoice, slackWaitLabel, SLACK_HELD_DONE_NOTE, SLACK_HELD_GONE_NOTE, SLACK_HELD_NOT_PASSED_NOTE, type SentWait } from '../shared/slack-held.ts';
import { heldMessage, noteWaitAnsweredInSlack, reopenHeldStart, setHeldMessage } from './slack-held.ts';

const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;
export const SLACK_PROMPT_MAX = 32_000;
/** A turn end seen before its workspace was linked (the spawn returns around the first output) is kept this long. */
const EARLY_TURN_END_MS = 60_000;
/** #850: `orchestra slack reply` waits this long for Slack's ts; past it the post stays queued (retried, never re-sent by the caller). */
const AGENT_POST_WAIT_MS = 25_000;
export const AGENT_POST_MAX = 12_000;
/** #1081: long enough for Slack to answer after its retries: a post given up on but made would leave a question thread nothing is linked to. */
const OWNER_THREAD_WAIT_MS = 120_000;
/** #1077: a re-read waits out every `Retry-After` Slack asks; a process that dies rejects it at once. */
const SLACK_LISTENING_READ_WAIT_MS = 2 * 3600_000;

export interface SlackTurnEnd {
  seq: number;
  at: number;
  isError: boolean;
  stopReason: string;
  resultText: string | null;
  durationMs: number | null;
}

/** What main pushes to the Slack process: post this reply, swap the reaction. `id` is acked by `/slack/replied`. */
export interface SlackOutboxItem {
  id: number;
  key: string;
  channel: string;
  threadTs?: string;
  text: string;
  reaction: 'white_check_mark' | 'x';
  /** The message the 👀 is on (the demande this reply answers). */
  reactionTs: string;
  /** #818: a plain note in the thread (an agent's question, a hint) — no reaction, and it is NOT the bot's last reply (`lastReplyTs` stays). */
  note?: boolean;
}

export type AgentPostResult = { ok: true; ts?: string; queued?: true } | { ok: false; error: string };
export type AgentEditResult = { ok: true } | { ok: false; error: string };

export interface SlackRoutesDeps {
  settings: () => SlackBotSettings;
  tokens: () => Promise<{ bot?: string; app?: string; user?: string }>;
  /** #1082: what the Slack process says of the owner's direct messages (user token checked). */
  setDmCoverage?: (c: SlackDmCoverage) => void;
  /** Every registered repo with whether it has a default Compte (`projectSlackRepos`): the repo step (#816) and the re-check of `/slack/start`. */
  repos: () => readonly SlackRepoRow[];
  /** THE human-click spawn path (`dispatchSpawnRequest({…, origin:'human'})`): top-level, repo's Compte, default model + effort. */
  spawn: (input: { repoPath: string; task: string }) => Promise<{ ok: boolean; id?: string; error?: string; startError?: string; failed?: true }>;
  /** #815: the demande's prompt with its Slack thread as labelled context (first demande = whole thread, later = since the bot's last reply). Absent ⇒ the bare request. */
  threadPrompt?: (input: { key: string; ts: string; prompt: string; lastReplyTs?: string; shared?: string }) => Promise<string>;
  /** The composer's send (`sdkSend(…, 'human')`). */
  send: (workspaceId: string, text: string) => Promise<void>;
  /** The fil lié workspace: live, archived (a later demande unarchives it, #814) or gone (deleted: a new workspace takes over). */
  workspaceState: (workspaceId: string) => WorkspaceState;
  /** The desktop's unarchive: the workspace and its run come back (#814). */
  unarchive: (workspaceId: string) => Promise<void>;
  mobileBase: () => string;
  /** #1078: the OPEN écoutes (the store's own reader unless a caller replaces it): where an agent may write, and who listens to a thread. */
  ecoutes?: (workspaceId?: string) => SlackListening[];
  apiBase?: () => string | undefined;
  /** #1078: the turn about to end was started by the CLI itself (background task, /loop), not by a queued prompt. */
  cliTurn?: (workspaceId: string) => boolean;
  /** #1078: the texts of the turns still queued — a demande absent from them when a turn is cut short never runs. */
  queuedInputs?: (workspaceId: string) => string[];
  setHealth: (h: SlackBotHealth) => void;
  /** An OWNER event reached `/slack/start`, `/slack/send` or `/slack/answer` (after the owner gate): « last demande » for Settings (#817). */
  onSlackRequest?: (at: number) => void;
  /** #818: offer an owner's thread message to a pending question. `handled: true` = it answered one (nothing else runs). Absent ⇒ never handled. */
  answerFromSlack?: (input: { key: string; workspaceId: string; user: string; text: string; ts: string }) => Promise<{ handled: boolean; outcome?: string }> | { handled: boolean; outcome?: string };
  /** #1139: are the direct messages on for this workspace (globally, for its repo, not born from Slack)? Its questions and permissions
   *  are then asked there. Absent ⇒ never. */
  mayAskOwner?: (workspaceId: string) => boolean;
  /** #1138: what an owner message in a wait thread means (`createSlackWaits().reply`); undefined = an ordinary demande. */
  waitReply?: (key: string, text: string, ts: string) => SlackWaitReply | undefined;
  /** #1075: the text of the turn that just ended in this workspace — an écoute's turn answers no demande, so nothing is posted at its end. */
  turnInput?: (workspaceId: string) => string | undefined;
  /** #1047: ORCHESTRA_HOME of the feature store — each owner demande is counted here, at its Slack entry. */
  featureHome: () => string;
  /** #1081: the name the human reads for a workspace — what a question thread in the direct messages starts with. */
  workspaceName?: (workspaceId: string) => string | undefined;
  /** #1140: the waits sent to the owner and still open, oldest first — while there is one, a message outside a thread is held. */
  sentWaits?: () => SentWait[];
  info?: (line: string) => void;
  now?: () => number;
}

export interface SlackRoutes {
  handlers: RpcHandlers;
  /** #1075: the bot's own user id, once Slack told it (`check-thread`): its messages wake no écoute. */
  noteBotUserId(id: string): void;
  /** main → the Slack process: run `op` there and wait for its answer (`/slack/response`). Rejects when no process is attached or on timeout. */
  request(op: string, body: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  /** #1078: the thread `slack read` reads: the running demande's, else the one fil lié; undefined = none that is safe. */
  askKey(workspaceId: string): string | undefined;
  /** #1081: the fil lié an agent's question is posted in (never a question thread); undefined = none that is safe. */
  questionKey(workspaceId: string): string | undefined;
  /** #1081/#1139: a workspace with no fil lié asks in a new thread of the owner's direct messages (linked to it); undefined = it does not. */
  openOwnerThread(workspaceId: string, requestId: string, body: string): Promise<OwnerThread> | undefined;
  /** #1139: would `openOwnerThread` ask the owner for this workspace (bot on, messages on, no fil lié)? */
  asksOwner(workspaceId: string): boolean;
  /** #1139: this request already has its owner thread (raised again after a restart). */
  hasOwnerThread(workspaceId: string, requestId: string): boolean;
  /** #1081: mark a question of the owner's direct messages as answered in Orchestra. */
  markAnswered(thread: OwnerThread): void;
  /** #1081/#1138: post `text` in the owner's direct messages, as a new root or in the thread `threadTs`; rejects unless Slack took it. Links nothing. */
  postOwnerRoot(text: string, threadTs?: string): Promise<{ key: string; channel: string; ts: string }>;
  /** #818: post `text` in the fil lié's thread as a plain note (no reaction, `lastReplyTs` untouched). False when the key is unknown. */
  postNote(key: string, text: string): boolean;
  /** #850/#1078: the workspace's own message where it may write (`orchestra slack reply [--to <place>]`): its fil lié or a place it listens to, refused before Slack is asked otherwise. Queued until Slack confirms (survives a process / app restart), never posted twice. */
  postFromAgent(workspaceId: string, text: string, to?: string): Promise<AgentPostResult>;
  /** #873: change a message this workspace posted with `postFromAgent` (`orchestra slack edit`): same thread, same token (the Slack process's), a ts it did not post is refused. */
  editFromAgent(workspaceId: string, ts: string, text: string, to?: string): Promise<AgentEditResult>;
  /** Feed one `agent:event` of any workspace; only a `turn-end` of a fil lié workspace posts. */
  onAgentEvent(workspaceId: string, event: { type: string } & Partial<SlackTurnEnd>): void;
  pendingReplies(): number;
}

/** `text` without its block `part` (alone, or set off by blank lines: a merged turn, a `!bash` output ahead of it); null when it has none. */
function cutBlock(text: string, part: string): string | null {
  for (let i = text.indexOf(part); i >= 0; i = text.indexOf(part, i + 1)) {
    const before = text.slice(0, i);
    const after = text.slice(i + part.length);
    if ((!before || before.endsWith('\n\n')) && (!after || after.startsWith('\n\n'))) return before + after;
  }
  return null;
}

export function createSlackRoutes(deps: SlackRoutesDeps): SlackRoutes {
  const now = deps.now ?? Date.now;
  const info = deps.info ?? (() => {});
  /** workspace id → the Slack message whose 👀 the next reply swaps (set by start / send). */
  // one entry per demande not yet answered, oldest first — persisted beside the fil lié table (#813 f2: a turn may outlive an app restart)
  const pending = {
    get: (ws: string) => { const l = pendingSlackRequests(ws); return l.length ? l : undefined; },
    set: (ws: string, list: PendingSlackRequest[]) => setPendingSlackRequests(ws, list),
    delete: (ws: string) => setPendingSlackRequests(ws, []),
  };
  const starting = new Set<string>();
  const outbox: SlackOutboxItem[] = [];
  const subscribers = new Set<(msg: unknown) => void>();
  const lastTurn = new Map<string, string>();
  const earlyTurnEnds = new Map<string, { at: number; ev: SlackTurnEnd }>();
  let nextId = 1;
  const agentWaiters = new Map<number, (ts: string) => void>();
  // #850: agent posts Slack never confirmed (an app restart in between) are re-offered to the next Slack process.
  for (const p of storedAgentPosts()) {
    outbox.push({ id: p.id, key: p.key, channel: p.channel, ...(p.threadTs ? { threadTs: p.threadTs } : {}), text: p.text, reaction: 'white_check_mark', reactionTs: '', note: true });
    nextId = Math.max(nextId, p.id + 1);
  }
  const asks = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  let nextAsk = 1;
  let botUserId: string | undefined;

  /** #1075: the open écoutes; one whose workspace is archived or gone is closed here. */
  const openSlackListenings = (): SlackListening[] =>
    listSlackListenings().filter((e) => {
      if (deps.workspaceState(e.workspaceId) === 'live') return true;
      closeSlackListening(e.id); // nothing listens any more
      return false;
    });

  /** Who never wakes an écoute. Null when the bot slack is off: no owner to exclude ⇒ wake nobody. */
  const excluded = (): { ownerId: string; botUserId?: string } | null => {
    const s = deps.settings();
    return s.enabled && s.slackUserId ? { ownerId: s.slackUserId, ...(botUserId ? { botUserId } : {}) } : null;
  };

  /** The ONE wake of an écoute, for a live message and one read again. True when the message matches. */
  function wakeListening(e: SlackListening, message: SlackListenedMessage): boolean {
    const exclude = excluded();
    if (!exclude || !matchSlackListenings(message, [e], exclude).length) return false;
    const author = e.awaited.find((a) => a.id === message.user || a.id === message.botId)?.name ?? message.user;
    // A whole channel: the message's own link says where it was said (and which thread to answer in).
    const place = message.dm
      ? slackPrivatePlace(message.channel, e.id)
      : e.threadTs ? `channel ${e.channel}, thread ${e.link}` : `channel ${e.channel}, ${message.threadTs ? 'in a thread' : 'top level'}, ${slackMessageLink(e.link, message)}`;
    wakeSlackListening(e.id, { ts: message.ts, user: message.user, author, place, text: message.text.slice(0, SLACK_PROMPT_MAX), ...(message.dm ? { channel: message.channel, dm: true as const } : {}) });
    return true;
  }

  // #1077
  const catchup = createSlackListeningCatchup({
    list: openSlackListenings,
    read: async (place) => {
      const r = (await request('read-since', place, SLACK_LISTENING_READ_WAIT_MS)) as { messages: SlackListenedMessage[]; failed?: { channel?: string; private?: string }; botUserId?: string };
      if (r.botUserId) botUserId = r.botUserId;
      return { messages: r.messages, failed: r.failed };
    },
    wake: (e, message) => {
      // 👀 as for a live one — never in the owner's conversation with a colleague (#1082).
      if (wakeListening(e, message) && !message.dm) void request('eyes', { channel: message.channel, ts: message.ts }).catch(() => {});
    },
    info,
  });

  /** #1075: a message of a place the bot sees, offered to the open écoutes. It is never a demande: it can only wake who listens. */
  function offerToSlackListenings(body: Record<string, unknown>): { ok: boolean; taken: boolean; error?: string } {
    const exclude = excluded();
    if (!exclude) return { ok: false, taken: false, error: 'bot slack is off' };
    const str = (v: unknown): string => (typeof v === 'string' ? v : '');
    const message: SlackListenedMessage = { team: str(body.team), channel: str(body.channel), ts: str(body.ts), ...(str(body.threadTs) ? { threadTs: str(body.threadTs) } : {}), user: str(body.user), ...(str(body.botId) ? { botId: str(body.botId) } : {}), text: str(body.text).slice(0, SLACK_PROMPT_MAX), ...(body.dm === true && str(body.channel).startsWith('D') ? { dm: true as const } : {}) };
    if (!message.team || !message.channel || !message.user || !isSlackTs(message.ts)) return { ok: false, taken: false, error: 'bad message' };
    const open = openSlackListenings();
    const matched = matchSlackListenings(message, open, exclude);
    for (const e of matched) if (!catchup.hold(e.id, message)) wakeListening(e, message);
    return { ok: true, taken: matched.length > 0 }; // `taken` = it wakes someone (👀)
  }

  /** The ONE gate every state-changing route passes: the feature is on and the author is the configured owner. */
  function ownerGate(body: Record<string, unknown>): { ok: true } | { ok: false; error: string } {
    const s = deps.settings();
    if (!s.enabled || !s.slackUserId) return { ok: false, error: 'bot slack is off' };
    if (body.user !== s.slackUserId) return { ok: false, error: 'not-owner' };
    return { ok: true };
  }

  function parseCommon(body: Record<string, unknown>): { key: string; ts: string; prompt: string } | { error: string } {
    const key = typeof body.key === 'string' ? body.key : '';
    const at = parseLinkedThreadKey(key);
    // #1080: a direct message is only ever linked by thread.
    if (!at || (at.channel.startsWith('D') && !at.threadTs)) return { error: 'bad key' };
    const ts = typeof body.ts === 'string' ? body.ts : '';
    if (!SLACK_TS.test(ts)) return { error: 'bad ts' };
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt || prompt.length > SLACK_PROMPT_MAX) return { error: `prompt must be 1–${SLACK_PROMPT_MAX} characters` };
    return { key, ts, prompt };
  }

  function push(item: SlackOutboxItem): void {
    outbox.push(item);
    for (const s of subscribers) s({ t: 'reply', item });
  }

  const slackListeningsOf = deps.ecoutes ?? listSlackListenings;

  /** #1078: the ONE live workspace listening to the thread of `key`; undefined with none or several (and for a whole-channel écoute: not a listened thread). */
  function listenerOf(key: string): string | undefined {
    const at = parseLinkedThreadKey(key);
    if (!at?.threadTs) return undefined;
    const ids = new Set(slackListeningsOf().filter((e) => e.team === at.team && e.channel === at.channel && e.threadTs === at.threadTs && deps.workspaceState(e.workspaceId) === 'live').map((e) => e.workspaceId));
    return ids.size === 1 ? [...ids][0] : undefined;
  }

  /** A fil lié asks there only; with the messages off for this workspace it asks in Orchestra only (#1139). */
  function asksOwner(workspaceId: string): boolean {
    const s = deps.settings();
    return s.enabled && !!s.slackUserId && !linkedThreadKeysOfWorkspace(workspaceId).length && !!deps.mayAskOwner?.(workspaceId);
  }
  const ownerThreadKey = (workspaceId: string, requestId: string): string | undefined => questionKeysOfWorkspace(workspaceId).find((k) => resolveLinkedThread(k)?.question === requestId);

  /** Every thread whose demandes a workspace answers: its fil liés, then (#1081) the question threads it opened. */
  const linkedKeys = (workspaceId: string): string[] => [...linkedThreadKeysOfWorkspace(workspaceId), ...questionKeysOfWorkspace(workspaceId)];

  /** #1078: the thread of the demande whose turn runs now, if it has a prompt of its own. */
  function runningKey(workspaceId: string): string | undefined {
    const input = deps.cliTurn?.(workspaceId) ? '' : (deps.turnInput?.(workspaceId) ?? '');
    return (pending.get(workspaceId) ?? []).find((d) => d.prompt && cutBlock(input, d.prompt) !== null)?.key;
  }

  function turnEnded(workspaceId: string, ev: SlackTurnEnd): void {
    const link = findLinkedThreadByWorkspace(workspaceId);
    const linkKey = link?.key ?? questionKeysOfWorkspace(workspaceId)[0];
    // #1080: no link and still a demande owed = one whose DM link was dropped on upgrade; it gets its reply.
    const owed = pending.get(workspaceId) ?? [];
    if (!linkKey && !owed.length) return;
    const stamp = `${ev.seq}@${ev.at}`;
    if (lastTurn.get(workspaceId) === stamp) return; // the same event twice never posts twice
    lastTurn.set(workspaceId, stamp);
    // A reply answers ONE demande from Slack: no entry ⇒ a turn typed in Orchestra, an auto-resume, or the synthetic twin of an interrupt — never a post.
    const input = deps.turnInput?.(workspaceId) ?? '';
    const cut = ev.stopReason === 'interrupted' || (ev.isError && ev.durationMs === null);
    // #1078: a demande with a `prompt` is answered by the ONE turn that carries it; a turn cut short drops those that will now never run.
    let rest = deps.cliTurn?.(workspaceId) ? '' : input;
    const queued = cut ? (deps.queuedInputs?.(workspaceId) ?? []) : [];
    const own = new Map<string, PendingSlackRequest>(); // per thread: a merged turn is posted once in each
    const taken: PendingSlackRequest[] = [];
    const dropped: PendingSlackRequest[] = [];
    for (const d of owed) {
      if (!d.prompt) continue;
      const after = cutBlock(rest, d.prompt);
      if (after !== null) {
        rest = after;
        own.set(d.key ?? linkKey ?? '', d);
        taken.push(d);
      } else if (cut && !queued.some((q) => cutBlock(q, d.prompt!) !== null)) dropped.push(d);
    }
    if (taken.length || dropped.length) {
      pending.set(workspaceId, owed.filter((d) => !taken.includes(d) && !dropped.includes(d)));
      for (const d of own.values()) post(workspaceId, linkKey, ev, d, ev.resultText);
      for (const d of dropped) post(workspaceId, linkKey, ev, d, null);
      return;
    }
    // No `prompt`: the oldest demande takes the turn, unless an écoute started it (#1075) — cut short, it took the queued ones with it.
    const foreign = parseSlackListeningPrompt(input) !== null;
    if (foreign && !cut) return;
    const i = owed.findIndex((d) => !d.prompt);
    if (i < 0) return;
    const [target] = owed.splice(i, 1);
    // #1214: the later demandes this same turn read (their text is one of its inputs) are answered with it — one post per thread.
    let left = foreign ? '' : ((target.text ? cutBlock(input, target.text) : null) ?? input);
    const perThread = new Map<string, PendingSlackRequest>([[target.key ?? linkKey ?? '', target]]);
    const also = owed.filter((d) => {
      const after = !d.prompt && d.text ? cutBlock(left, d.text) : null;
      if (after === null) return false;
      left = after;
      perThread.set(d.key ?? linkKey ?? '', d);
      return true;
    });
    pending.set(workspaceId, owed.filter((d) => !also.includes(d)));
    for (const d of perThread.values()) post(workspaceId, linkKey, ev, d, foreign ? null : ev.resultText);
  }

  function post(workspaceId: string, linkKey: string | undefined, ev: SlackTurnEnd, target: PendingSlackRequest, text: string | null): void {
    const key = target.key ?? linkKey ?? ''; // #1078: the thread the demande came from
    const where = parseLinkedThreadKey(key);
    if (!where) return;
    const reply = formatSlackReply({
      text: text ?? (ev.stopReason === 'interrupted' ? '(interrompu)' : null),
      outcome: ev.isError || ev.stopReason === 'interrupted' ? 'failed' : 'ok',
      durationMs: ev.durationMs ?? now() - target.at, // the SDK's own turn clock; else since the demande arrived
      workspaceId,
      mobileBase: deps.mobileBase(),
    });
    push({ id: nextId++, key, channel: where.channel, ...(where.threadTs ? { threadTs: where.threadTs } : {}), text: reply.text, reaction: reply.reaction, reactionTs: target.ts });
  }

  /** `durable`: offered again to every Slack process / app start until Slack confirms it, like an agent's own post. */
  function postNote(key: string, text: string, durable = false): boolean {
    const where = parseLinkedThreadKey(key);
    if (!where) return false;
    const at = { id: nextId++, key, channel: where.channel, ...(where.threadTs ? { threadTs: where.threadTs } : {}), text };
    if (durable) setStoredAgentPosts(storedAgentPosts().concat({ ...at, at: now() }));
    push({ ...at, reaction: 'white_check_mark', reactionTs: '', note: true });
    return true;
  }

  function postOwnerRoot(text: string, threadTs?: string): Promise<{ key: string; channel: string; ts: string }> {
    const s = deps.settings();
    if (!s.enabled || !s.slackUserId) return Promise.reject(new Error('bot slack is off'));
    // `user` = the owner's member id: Slack opens the bot's own direct message with them, nothing a colleague can read.
    return request('post-owner-thread', { user: s.slackUserId, text, ...(threadTs ? { threadTs } : {}) }, OWNER_THREAD_WAIT_MS).then((r) => {
      const at = r as { team?: unknown; channel?: unknown; ts?: unknown };
      if (typeof at?.team !== 'string' || typeof at.channel !== 'string' || !at.channel.startsWith('D') || typeof at.ts !== 'string' || !SLACK_TS.test(at.ts)) throw new Error('slack did not post in the direct messages');
      return { key: linkedThreadKeyOf({ team: at.team, channel: at.channel, threadTs: at.ts }), channel: at.channel, ts: at.ts };
    });
  }

  function request(op: string, body: Record<string, unknown>, timeoutMs = 20_000): Promise<unknown> {
    if (!subscribers.size) return Promise.reject(new Error('the Slack process is not running'));
    const id = nextAsk++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        asks.delete(id);
        reject(new Error('the Slack process did not answer'));
      }, timeoutMs);
      asks.set(id, { resolve, reject, timer });
      for (const s of subscribers) s({ t: 'request', id, op, body });
    });
  }

  async function sendInto(body: Record<string, unknown>, announce: boolean): Promise<{ ok: boolean; error?: string; failed?: true }> {
    const gate = ownerGate(body);
    if (!gate.ok) return gate;
    const c = parseCommon(body);
    if ('error' in c) return { ok: false, error: c.error };
    let fl = resolveLinkedThread(c.key);
    // #1078: the owner mentions the bot in a listened thread that is not a fil lié — it goes to the one listening workspace and links the thread to it.
    const listener = !fl && announce ? listenerOf(c.key) : undefined;
    if (listener) {
      recordLinkedThread(c.key, listener);
      fl = resolveLinkedThread(c.key);
    }
    if (!fl) return { ok: false, error: 'not linked' };
    // #1138: decided before any await — a second « ok » must find the wait already answered.
    const wait = deps.waitReply?.(c.key, c.prompt, c.ts);
    if (wait && 'refused' in wait) return { ok: false, error: wait.refused };
    if (announce) deps.onSlackRequest?.(now());
    // Every later demande of a fil lié goes through continueLinkedThread (#814, c6): same workspace / unarchived / re-created when deleted.
    const shared = typeof body.shared === 'string' && body.shared ? { shared: body.shared } : {}; // #1140: a held message's forward is in no thread of this fil lié
    const prompt = deps.threadPrompt ? await deps.threadPrompt({ key: c.key, ts: c.ts, prompt: c.prompt, lastReplyTs: fl.lastReplyTs, ...shared }) : c.prompt; // #815: the thread's context since the last reply
    const recreating = !starting.has(c.key);
    if (recreating) starting.add(c.key); // a re-created workspace's first turn may end before the fil lié is re-pointed: keep it (earlyTurnEnds)
    let delivered = false;
    try {
      const r = await continueLinkedThread(c.key, prompt, c.ts);
      if (!r.ok) return { ok: false, error: r.error, ...(r.failed ? { failed: true as const } : {}) };
      delivered = true;
      wait?.delivered();
      if (r.how === 'recreated') {
        const early = earlyTurnEnds.get(r.workspaceId);
        earlyTurnEnds.delete(r.workspaceId);
        if (early && now() - early.at < EARLY_TURN_END_MS) turnEnded(r.workspaceId, early.ev);
      }
      return { ok: true };
    } finally {
      if (!delivered) wait?.failed();
      if (recreating) starting.delete(c.key);
    }
  }

  /** `/slack/start` past the owner gate: the first demande of a thread. */
  async function startLinkedThread(body: Record<string, unknown>): Promise<{ ok: boolean; id?: string; error?: string; code?: string; failed?: true }> {
    const c = parseCommon(body);
    if ('error' in c) return { ok: false, error: c.error };
    const repoPath = typeof body.repoPath === 'string' ? body.repoPath : '';
    const repoCheck = checkSlackStartRepo(repoPath, deps.repos());
    if (!repoCheck.ok) return repoCheck;
    if (resolveLinkedThread(c.key)) return { ok: false, error: 'already linked' };
    if (starting.has(c.key)) return { ok: false, error: 'already starting' };
    deps.onSlackRequest?.(now());
    starting.add(c.key);
    try {
      const task = deps.threadPrompt ? await deps.threadPrompt({ key: c.key, ts: c.ts, prompt: c.prompt }) : c.prompt;
      const res = await deps.spawn({ repoPath, task });
      // A workspace that exists but did not start is a failure; nothing created is a refusal unless the spawn says it broke.
      if (!res.ok || !res.id) return { ok: false, error: res.startError ?? res.error ?? 'spawn failed', ...(res.id || res.failed ? { failed: true as const } : {}) };
      recordLinkedThread(c.key, res.id);
      pending.set(res.id, [{ ts: c.ts, at: now(), key: c.key }]);
      info(`demande slack: workspace ${res.id} started for thread ${c.key}`);
      const early = earlyTurnEnds.get(res.id);
      earlyTurnEnds.delete(res.id);
      if (early && now() - early.at < EARLY_TURN_END_MS) turnEnded(res.id, early.ev);
      return { ok: true, id: res.id };
    } finally {
      starting.delete(c.key);
    }
  }

  configureContinueLinkedThread({
    resolveLinkedThread,
    recordLinkedThread,
    workspaceState: deps.workspaceState,
    unarchive: deps.unarchive,
    send: deps.send,
    create: deps.spawn,
    defaultRepo: () => {
      const d = deps.settings().defaultRepo;
      return d && deps.repos().some((r) => r.path === d) ? d : undefined;
    },
    owe: (id, ts, key, prompt) => {
      // #1078: private turns exist (it listens, serves several threads, or #1081 this is a question thread) ⇒ the reply is bound to the demande's own turn.
      const bound = slackListeningsOf(id).length > 0 || linkedKeys(id).length > 1 || questionKeysOfWorkspace(id).includes(key);
      // #1214: an unbound one keeps its text too — a demande read in the same turn as another is answered by that turn.
      pending.set(id, [...(pending.get(id) ?? []), { ts, at: now(), key, ...(prompt ? (bound ? { prompt } : { text: prompt }) : {}) }]);
    },
    unowe: (id, ts) => {
      const rest = (pending.get(id) ?? []).filter((x) => x.ts !== ts); // by ts: the table hands back copies
      if (rest.length) pending.set(id, rest);
      else pending.delete(id);
    },
    isOwed: (id, ts) => (pending.get(id) ?? []).some((x) => x.ts === ts),
    readThread: async (key) => {
      const items = await request('read-thread', { key });
      return Array.isArray(items) ? (items as ThreadItem[]) : [];
    },
    info,
  });

  /** #1140: the named list of a held channel mention, in the owner's direct messages. */
  const listing = new Set<string>();
  async function postHeldList(key: string): Promise<void> {
    if (listing.has(key)) return;
    listing.add(key);
    try {
      for (let tries = 0; ; tries++) {
        const held = heldMessage(key);
        if (!held || held.done || held.listKey) return;
        try {
          const root = await postOwnerRoot(formatSlackHeldChoices(held.options.map(slackWaitLabel)));
          const now = heldMessage(key);
          if (now) setHeldMessage({ ...now, listKey: root.key });
          return;
        } catch (e) {
          info(`slack: the list of a held mention was not posted: ${e instanceof Error ? e.message : String(e)}`);
          const delay = OWNER_POST_RETRY_MS[tries];
          if (delay === undefined) return; // an unreadable choice offers it again
          await new Promise((r) => (setTimeout(r, delay) as NodeJS.Timeout).unref?.());
        }
      }
    } finally {
      listing.delete(key);
    }
  }

  /** #1140: an owner message that would start a demande (direct, or a mention). `taken` = handled here; `start` = the held message to start now. */
  async function holdOrPick(body: Record<string, unknown>): Promise<{ ok: boolean; taken?: boolean; error?: string; picked?: 'wait' | 'new'; start?: { key: string; channel: string; ts: string; text: string } }> {
    const c = parseCommon(body);
    if ('error' in c) return { ok: false, error: c.error };
    const held = heldMessage(c.key);
    if (!held) {
      const waits = body.threaded === true ? [] : (deps.sentWaits?.() ?? []);
      if (!waits.length) return { ok: true, taken: false };
      const shared = typeof body.shared === 'string' && body.shared ? body.shared.slice(0, SLACK_PROMPT_MAX) : undefined;
      // Stored BEFORE the question is posted: a choice can never arrive for a message nothing holds.
      setHeldMessage({ key: c.key, ts: c.ts, text: c.prompt, ...(shared ? { shared } : {}), options: waits, at: now() });
      // A mention is read by colleagues: numbers there, the names in the direct messages.
      if (parseLinkedThreadKey(c.key)!.channel.startsWith('D')) postNote(c.key, formatSlackHeldChoices(waits.map(slackWaitLabel)), true);
      else {
        postNote(c.key, formatSlackHeldChoicesShared(waits.length), true);
        void postHeldList(c.key);
      }
      return { ok: true, taken: true };
    }
    // The held message itself again (Slack redelivered it to a restarted process): neither a choice nor a second question.
    if (c.ts === held.ts) return { ok: true, taken: true };
    if (held.done) {
      postNote(c.key, SLACK_HELD_DONE_NOTE);
      return { ok: true, taken: true };
    }
    const choice = parseSlackHeldChoice(c.prompt, held.options.length);
    if (choice.kind === 'unclear') {
      postNote(c.key, formatSlackHeldHint(held.options.length));
      if (!parseLinkedThreadKey(held.key)!.channel.startsWith('D')) void postHeldList(held.key); // not there yet (a restart, Slack refused it)
      return { ok: true, taken: true };
    }
    const offered = choice.kind === 'wait' ? held.options[choice.index] : undefined;
    // Read again: a wait settled since the question (its thread may now hold another one) takes nothing.
    const wait = offered && deps.sentWaits?.().find((w) => w.waitId === offered.waitId);
    if (offered && (!wait || deps.workspaceState(wait.workspaceId) !== 'live')) {
      postNote(c.key, SLACK_HELD_GONE_NOTE);
      return { ok: true, taken: true };
    }
    // Claimed synchronously, before any await: a held message goes ONE way, ONCE (a crash after this loses it, never doubles it).
    setHeldMessage({ ...held, done: choice.kind });
    const heldIn = parseLinkedThreadKey(held.key)!.channel;
    if (!wait) return { ok: true, taken: true, picked: 'new', start: { key: held.key, channel: heldIn, ts: held.ts, text: held.text } };
    // 👀 before the delivery: the turn's reply swaps it, and must not run ahead of it. A held mention gets none: the reply goes to the
    // wait's thread, another conversation, which could not swap it.
    const mark = heldIn === parseLinkedThreadKey(wait.key)?.channel;
    if (mark) await request('eyes', { channel: heldIn, ts: held.ts }).catch(() => {});
    let sent: { ok?: boolean; handled?: boolean; outcome?: string; error?: string };
    try {
      // The SAME door as a reply written in the wait's thread: whatever that path does with an answer (and refuses) applies.
      sent = (await handlers.call('/slack/answer', { user: body.user, key: wait.key, text: held.text, ...(held.shared ? { shared: held.shared } : {}), ts: held.ts, fallbackSend: true })) as typeof sent;
    } catch (e) {
      sent = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    const unmark = async (swap: 'none' | 'white_check_mark'): Promise<unknown> => (mark ? request('eyes', { channel: heldIn, ts: held.ts, swap }).catch(() => {}) : undefined);
    if (!sent.ok) {
      setHeldMessage(held); // nothing was delivered: it can be picked again
      await unmark('none');
      postNote(c.key, SLACK_HELD_NOT_PASSED_NOTE);
      return { ok: true, taken: true };
    }
    // Taken without a turn to answer (a parked question's answer), or refused by the wait's thread (a bare « ok » once it is settled).
    if (sent.handled) {
      await unmark(sent.outcome === 'answered' ? 'white_check_mark' : 'none');
      if (sent.outcome !== 'answered') {
        setHeldMessage(held);
        postNote(c.key, SLACK_HELD_NOT_PASSED_NOTE);
        return { ok: true, taken: true };
      }
    }
    return { ok: true, taken: true, picked: 'wait' };
  }

  const handlers: RpcHandlers = {
    async call(route, body) {
      switch (route) {
        case '/slack/hello': {
          // The Slack process asks once at boot: the tokens never ride an environment variable or a file.
          const s = deps.settings();
          if (!s.enabled) return { ok: false, error: 'bot slack is off' };
          const t = await deps.tokens();
          if (!t.bot || !t.app) return { ok: false, error: 'tokens missing' };
          const apiBase = deps.apiBase?.();
          return { ok: true, botToken: t.bot, appToken: t.app, ...(t.user ? { userToken: t.user, ownerId: s.slackUserId } : {}), ...(apiBase ? { apiBase } : {}) };
        }
        case '/slack/settings': {
          const s = deps.settings();
          return { ok: true, enabled: s.enabled, slackUserId: s.slackUserId, defaultRepo: s.defaultRepo };
        }
        case '/slack/health': {
          const state = body.state === 'connected' ? 'connected' : 'disconnected';
          const reason = typeof body.reason === 'string' ? body.reason.slice(0, 200) : undefined;
          deps.setHealth(state === 'connected' ? { state } : { state, ...(reason ? { reason } : {}) });
          if (state === 'connected' && deps.settings().enabled) catchup.connected(); // #1077
          return { ok: true };
        }
        case '/slack/awaited': {
          // #1082: whose direct messages the process may pass on — asked before it sends anything about one.
          const who = excluded();
          return who ? { ok: true, ownerId: who.ownerId, ids: [...new Set(openSlackListenings().flatMap((e) => e.awaited.map((a) => a.id)))] } : { ok: false };
        }
        case '/slack/dm': {
          const reason = typeof body.reason === 'string' ? body.reason.slice(0, 200) : undefined;
          deps.setDmCoverage?.({ covered: body.covered === true, ...(reason ? { reason } : {}) });
          return { ok: true };
        }
        case '/slack/repos': {
          // #816: the registered repos, for the process's repo step (it never reads the store). Owner-gated like every route that serves Orchestra's state.
          const gate = ownerGate(body);
          if (!gate.ok) return gate;
          return { ok: true, repos: deps.repos() };
        }
        case '/slack/lookup': {
          const key = typeof body.key === 'string' ? body.key : '';
          const fl = parseLinkedThreadKey(key) ? resolveLinkedThread(key) : undefined;
          // #1078: `listener` = one workspace listens to this thread — a mention goes to it (`/slack/send` links it), no repo step.
          // #1140: `held` = a message of this thread waits for a choice — a reply there is read without a mention.
          const held = !fl && heldMessage(key);
          return { ok: true, linked: !!fl, listener: !fl && !!listenerOf(key), held: !!held && !held.done };
        }
        case '/slack/start': {
          const gate = ownerGate(body);
          if (!gate.ok) return gate;
          const res = await countRemote(deps.featureHome, 'slack', '/slack/start', () => startLinkedThread(body));
          if (!res.ok && !res.failed && typeof body.key === 'string') reopenHeldStart(body.key); // #1140
          return res;
        }
        case '/slack/refused': {
          // #1047: the process refused the owner's demande at the repo step — no `/slack/start` ever comes, so it is counted here.
          const gate = ownerGate(body);
          if (!gate.ok) return gate;
          recordRemoteUse(deps.featureHome, 'slack', '/slack/start', body.failed === true ? 'failed' : 'refused');
          if (typeof body.key === 'string') reopenHeldStart(body.key); // #1140: no start was asked, so nothing exists
          return { ok: true };
        }
        case '/slack/hold': {
          const gate = ownerGate(body);
          if (!gate.ok) return gate;
          return holdOrPick(body);
        }
        case '/slack/send': {
          const gate = ownerGate(body);
          if (!gate.ok) return gate;
          return countRemote(deps.featureHome, 'slack', '/slack/send', () => sendInto(body, true));
        }
        case '/slack/answer': {
          // An owner's non-mention message in a bound fil lié: a pending question may take it; else a DM is an ordinary demande, a thread message is context only.
          const gate = ownerGate(body);
          if (!gate.ok) return gate;
          // #1047: only a message meant to run something is a demande — refused here, it is a refused send.
          const refuse = (error: string): { ok: false; error: string } => {
            if (body.fallbackSend === true) recordRemoteUse(deps.featureHome, 'slack', '/slack/send', 'refused');
            return { ok: false, error };
          };
          const c = parseCommon({ ...body, prompt: body.text });
          if ('error' in c) return refuse(c.error);
          const fl = resolveLinkedThread(c.key);
          if (!fl) return refuse('not linked');
          let stale = false;
          // #817: « last demande » moves only when the message was answered or sent — thread chatter that ran nothing is not a demande.
          if (deps.answerFromSlack) {
            let r: { handled: boolean; outcome?: string };
            try {
              r = await deps.answerFromSlack({ key: c.key, workspaceId: fl.workspaceId, user: String(body.user), text: c.prompt, ts: c.ts });
            } catch (e) {
              recordRemoteUse(deps.featureHome, 'slack', '/slack/answer', 'failed');
              throw e;
            }
            stale = r.outcome === 'stale';
            if (r.handled) {
              // #1140: answered in a question thread of the direct messages — the turn that asked is owed its reply THERE, and the
              // workspace's next wait follows.
              if (r.outcome === 'answered' && fl.question) {
                const prompt = deps.turnInput?.(fl.workspaceId);
                pending.set(fl.workspaceId, [...(pending.get(fl.workspaceId) ?? []), { ts: c.ts, at: now(), key: c.key, ...(prompt ? { prompt } : {}) }]);
                noteWaitAnsweredInSlack(fl.workspaceId, c.key);
              }
              // An unreadable reply or a late one to a settled question changes nothing: refused.
              recordRemoteUse(deps.featureHome, 'slack', '/slack/answer', r.outcome === 'unclear' || r.outcome === 'already-answered' ? 'refused' : 'ok');
              deps.onSlackRequest?.(now());
              return { ok: true, handled: true, ...(r.outcome ? { outcome: r.outcome } : {}) };
            }
          }
          if (body.fallbackSend !== true) {
            if (stale) recordRemoteUse(deps.featureHome, 'slack', '/slack/answer', 'refused'); // the question died: the answer did nothing
            return { ok: true, handled: false };
          }
          const sent = await countRemote(deps.featureHome, 'slack', '/slack/send', () => sendInto({ ...body, prompt: c.prompt }, false));
          if (sent.ok) deps.onSlackRequest?.(now());
          return { ...sent, handled: false };
        }
        case '/slack/ecoute':
          return offerToSlackListenings(body);
        case '/slack/response': {
          const a = typeof body.id === 'number' ? asks.get(body.id) : undefined;
          if (!a) return { ok: true };
          asks.delete(body.id as number);
          clearTimeout(a.timer);
          if (body.ok === false) a.reject(new Error(typeof body.error === 'string' ? body.error.slice(0, 200) : 'slack request failed'));
          else a.resolve(body.result);
          return { ok: true };
        }
        case '/slack/replied': {
          // The process posted item `id` as message `ts`: the table remembers it and the outbox forgets the item.
          const id = typeof body.id === 'number' ? body.id : -1;
          const i = outbox.findIndex((o) => o.id === id);
          if (i < 0) return { ok: true };
          const [item] = outbox.splice(i, 1);
          const stored = storedAgentPosts();
          const agentPost = stored.find((p) => p.id === id);
          if (agentPost) {
            setStoredAgentPosts(stored.filter((p) => p.id !== id));
            // #873: Slack confirmed an agent's own post: remember WHO posted it — the only messages `orchestra slack edit` may touch.
            const owner = agentPost.workspaceId ?? resolveLinkedThread(agentPost.key)?.workspaceId;
            if (owner && typeof body.ts === 'string' && SLACK_TS.test(body.ts)) recordAgentPostedTs({ workspaceId: owner, key: agentPost.key, ts: body.ts });
          }
          if (typeof body.ts === 'string' && SLACK_TS.test(body.ts)) agentWaiters.get(id)?.(body.ts);
          agentWaiters.delete(id);
          if (!item.note && typeof body.ts === 'string' && SLACK_TS.test(body.ts)) setLinkedThreadReply(item.key, body.ts);
          return { ok: true };
        }
        default:
          return { ok: false, error: 'unknown route' };
      }
    },
    stream(route, pushMsg) {
      if (route !== '/slack/events') return null;
      subscribers.add(pushMsg);
      // A process that restarted gets every reply it never confirmed.
      for (const item of outbox) pushMsg({ t: 'reply', item });
      return () => {
        subscribers.delete(pushMsg);
        if (subscribers.size) return;
        // The Slack process is gone: the next connection reads each place again, and what it was asked will never be answered (#1077).
        catchup.stop();
        for (const [id, a] of asks) {
          asks.delete(id);
          clearTimeout(a.timer);
          a.reject(new Error('the Slack process stopped'));
        }
      };
    },
  };

  return {
    handlers,
    request,
    noteBotUserId(id) {
      botUserId = id;
    },
    askKey(workspaceId) {
      const own = linkedThreadKeysOfWorkspace(workspaceId);
      if (own.length <= 1 && !questionKeysOfWorkspace(workspaceId).length) return own[0];
      // #1078: several threads — the one of the demande whose turn runs now, else the only fil lié (never another audience's).
      const running = runningKey(workspaceId);
      return running ?? (own.length === 1 ? own[0] : undefined);
    },
    questionKey(workspaceId) {
      const own = linkedThreadKeysOfWorkspace(workspaceId);
      if (own.length <= 1) return own[0];
      const running = runningKey(workspaceId);
      return running && own.includes(running) ? running : undefined;
    },
    asksOwner,
    hasOwnerThread(workspaceId, requestId) {
      return !!ownerThreadKey(workspaceId, requestId);
    },
    openOwnerThread(workspaceId, requestId, body) {
      const s = deps.settings();
      if (!asksOwner(workspaceId)) return undefined;
      const text = formatSlackOwnerThread(deps.workspaceName?.(workspaceId) ?? workspaceId, body);
      // The same request raised again (after a restart) keeps its thread: an answer there still closes it.
      const had = ownerThreadKey(workspaceId, requestId);
      const where = had ? parseLinkedThreadKey(had) : null;
      if (had && where?.threadTs) return Promise.resolve({ key: had, channel: where.channel, ts: where.threadTs, text });
      return postOwnerRoot(text).then((root) => {
        recordLinkedThread(root.key, workspaceId, { question: requestId });
        return { ...root, text };
      });
    },
    postOwnerRoot,
    markAnswered(thread) {
      void request('update-message', { channel: thread.channel, ts: thread.ts, text: `${thread.text}\n\n${SLACK_ANSWERED_IN_ORCHESTRA_NOTE}` }).catch((e) => {
        info(`slack: the answered mark failed: ${e instanceof Error ? e.message : String(e)}`);
        postNote(thread.key, SLACK_ANSWERED_IN_ORCHESTRA_NOTE); // a question too long to edit is still told in its thread
      });
    },
    postNote,
    async postFromAgent(workspaceId, text, to) {
      const s = deps.settings();
      if (!s.enabled) return { ok: false, error: 'bot slack is off in this Orchestra' };
      // The ONE gate, before anything reaches Slack: the caller is the host-resolved workspace; `to` only chooses among ITS fil lié(s) and ITS open écoutes.
      // #1081: a turn of a question thread answers THERE by default (never the fil lié a colleague reads); `to` may name any of them.
      const running = runningKey(workspaceId);
      const places = to?.trim() ? linkedKeys(workspaceId) : running && questionKeysOfWorkspace(workspaceId).includes(running) ? [running] : linkedThreadKeysOfWorkspace(workspaceId);
      const at = resolveSlackPlace(to, places, slackListeningsOf(workspaceId));
      if (!at.ok) return at;
      const { key, channel, threadTs } = at.place;
      const raw = text.trim();
      if (!raw) return { ok: false, error: 'nothing to post: the text is empty' };
      if (raw.length > AGENT_POST_MAX) return { ok: false, error: `the text is too long (${raw.length} > ${AGENT_POST_MAX} characters) — post the outcome, not the log` };
      if (!subscribers.size) return { ok: false, error: 'the Slack process is not running — nothing was posted' };
      const id = nextId++;
      const posted = formatSlackFollowUp({ text: raw, workspaceId, mobileBase: deps.mobileBase() });
      setStoredAgentPosts([...storedAgentPosts(), { id, key, workspaceId, channel, ...(threadTs ? { threadTs } : {}), text: posted, at: now() }]);
      const confirmed = new Promise<string | undefined>((resolve) => {
        const timer = setTimeout(() => {
          agentWaiters.delete(id);
          resolve(undefined);
        }, AGENT_POST_WAIT_MS);
        agentWaiters.set(id, (ts) => {
          clearTimeout(timer);
          resolve(ts);
        });
      });
      push({ id, key, channel, ...(threadTs ? { threadTs } : {}), text: posted, reaction: 'white_check_mark', reactionTs: '', note: true });
      const ts = await confirmed;
      return ts ? { ok: true, ts } : { ok: true, queued: true };
    },
    async editFromAgent(workspaceId, ts, text, to) {
      const s = deps.settings();
      if (!s.enabled) return { ok: false, error: 'bot slack is off in this Orchestra' };
      // Same gate as the post: the message is one THIS workspace posted (the record holds its place) and the place is still one it may write in.
      const own = linkedKeys(workspaceId);
      const ecoutes = slackListeningsOf(workspaceId);
      const posted = agentPostedKeys(workspaceId, ts);
      if (!own.length && !ecoutes.length && !posted.length) return { ok: false, error: 'this workspace has no linked Slack thread and listens nowhere — nothing to edit' };
      if (!SLACK_TS.test(ts)) return { ok: false, error: `bad message ts "${ts.slice(0, 40)}" — pass the value \`orchestra slack reply\` printed after "posted"` };
      if (!posted.length) return { ok: false, error: "this workspace did not post that message with `orchestra slack reply` — only those can be edited (never a human's message, the automatic turn reply or another workspace's)" };
      let places = posted.flatMap((k): SlackPlace[] => {
        const w = parseLinkedThreadKey(k);
        return w ? [{ key: k, channel: w.channel, ...(w.threadTs ? { threadTs: w.threadTs } : {}) }] : [];
      });
      if (to?.trim()) {
        const at = resolveSlackPlace(to, own, ecoutes);
        if (!at.ok) return at;
        places = places.filter((p) => p.key === at.place.key);
        if (!places.length) return { ok: false, error: 'this workspace did not post that message in that place' };
      }
      places = places.filter((p) => slackPlaceAllowed(p, own, ecoutes));
      if (!places.length) return { ok: false, error: 'that message is in a place you no longer listen to — nothing was edited' };
      if (places.length > 1) return { ok: false, error: 'two places have a message with that ts: say which with --to' };
      const raw = text.trim();
      if (!raw) return { ok: false, error: 'nothing to post: the text is empty' };
      if (raw.length > AGENT_POST_MAX) return { ok: false, error: `the text is too long (${raw.length} > ${AGENT_POST_MAX} characters) — post the outcome, not the log` };
      if (!subscribers.size) return { ok: false, error: 'the Slack process is not running — nothing was edited' };
      const body = formatSlackFollowUp({ text: raw, workspaceId, mobileBase: deps.mobileBase() }); // the link `reply` appends is kept
      try {
        await request('update-message', { channel: places[0].channel, ts, text: body });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : 'slack edit failed' };
      }
    },
    onAgentEvent(workspaceId, event) {
      if (event.type !== 'turn-end') return;
      const ev: SlackTurnEnd = {
        seq: typeof event.seq === 'number' ? event.seq : -1,
        at: typeof event.at === 'number' ? event.at : 0,
        isError: event.isError === true,
        stopReason: typeof event.stopReason === 'string' ? event.stopReason : 'end_turn',
        resultText: typeof event.resultText === 'string' ? event.resultText : null,
        durationMs: typeof event.durationMs === 'number' ? event.durationMs : null,
      };
      if (linkedKeys(workspaceId).length || pending.get(workspaceId)) return turnEnded(workspaceId, ev);
      // Not linked (yet): a start in flight may link it a moment later — keep the latest few seconds' worth.
      if (starting.size) {
        earlyTurnEnds.set(workspaceId, { at: now(), ev });
        for (const [id, e] of earlyTurnEnds) if (now() - e.at >= EARLY_TURN_END_MS) earlyTurnEnds.delete(id);
      }
    },
    pendingReplies: () => outbox.length,
  };
}
