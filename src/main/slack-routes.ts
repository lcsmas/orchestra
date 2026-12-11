// Bot slack — main's operations (#813). Served ONLY on the private fd-3 channel main hands the Slack process (never the hooks socket
// every local agent can reach: `/slack/start` and `/slack/send` run a prompt in bypassPermissions with the human's origin). Main
// RE-CHECKS everything the process sends — the owner, the shape, the registered repo — it never trusts the process's decision.
// Electron-free (every effect is injected) so `node --test` drives the real guards, the real fil lié table and the real Slack process.

import { parseFilLieKey, formatSlackReply, formatSlackFollowUp } from '../shared/slack-core.ts';
import type { SlackBotHealth, SlackBotSettings } from '../shared/slack-bot.ts';
import { checkSlackStartRepo, type SlackRepoRow } from '../shared/slack-repo.ts';
import { findFilLieByWorkspace, pendingDemandes, recordFilLie, resolveFilLie, setFilLieReply, setPendingDemandes, recordAgentPostedTs, setStoredAgentPosts, storedAgentPosts, wasPostedByAgent } from './slack-fil-lie.ts';
import { configureContinueFilLie, continueFilLie, type ThreadItem, type WorkspaceState } from './slack-continue.ts';
import type { RpcHandlers } from '../shared/acces-mobile-rpc.ts';

const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;
export const SLACK_PROMPT_MAX = 32_000;
/** A turn end seen before its workspace was linked (the spawn returns around the first output) is kept this long. */
const EARLY_TURN_END_MS = 60_000;
/** #850: `orchestra slack reply` waits this long for Slack's ts; past it the post stays queued (retried, never re-sent by the caller). */
const AGENT_POST_WAIT_MS = 25_000;
export const AGENT_POST_MAX = 12_000;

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
  tokens: () => Promise<{ bot?: string; app?: string }>;
  /** Every registered repo with whether it has a default Compte (`projectSlackRepos`): the repo step (#816) and the re-check of `/slack/start`. */
  repos: () => readonly SlackRepoRow[];
  /** THE human-click spawn path (`dispatchSpawnRequest({…, origin:'human'})`): top-level, repo's Compte, default model + effort. */
  spawn: (input: { repoPath: string; task: string }) => Promise<{ ok: boolean; id?: string; error?: string; startError?: string }>;
  /** #815: the demande's prompt with its Slack thread as labelled context (first demande = whole thread, later = since the bot's last reply). Absent ⇒ the bare request. */
  threadPrompt?: (input: { key: string; ts: string; prompt: string; lastReplyTs?: string }) => Promise<string>;
  /** The composer's send (`sdkSend(…, 'human')`). */
  send: (workspaceId: string, text: string) => Promise<void>;
  /** The fil lié workspace: live, archived (a later demande unarchives it, #814) or gone (deleted: a new workspace takes over). */
  workspaceState: (workspaceId: string) => WorkspaceState;
  /** The desktop's unarchive: the workspace and its run come back (#814). */
  unarchive: (workspaceId: string) => Promise<void>;
  mobileBase: () => string;
  apiBase?: () => string | undefined;
  setHealth: (h: SlackBotHealth) => void;
  /** An OWNER event reached `/slack/start`, `/slack/send` or `/slack/answer` (after the owner gate): « last demande » for Settings (#817). */
  onDemande?: (at: number) => void;
  /** #818: offer an owner's thread message to a pending question. `handled: true` = it answered one (nothing else runs). Absent ⇒ never handled. */
  answerFromSlack?: (input: { key: string; workspaceId: string; user: string; text: string; ts: string }) => Promise<{ handled: boolean }> | { handled: boolean };
  info?: (line: string) => void;
  now?: () => number;
}

export interface SlackRoutes {
  handlers: RpcHandlers;
  /** main → the Slack process: run `op` there and wait for its answer (`/slack/response`). Rejects when no process is attached or on timeout. */
  request(op: string, body: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  /** #818: post `text` in the fil lié's thread as a plain note (no reaction, `lastReplyTs` untouched). False when the key is unknown. */
  postNote(key: string, text: string): boolean;
  /** #850: the fil lié workspace's own message in its thread (`orchestra slack reply`). Refused for any workspace without a fil lié; queued until Slack confirms (survives a process / app restart), never posted twice. */
  postFromAgent(workspaceId: string, text: string): Promise<AgentPostResult>;
  /** #873: change a message this workspace posted with `postFromAgent` (`orchestra slack edit`): same thread, same token (the Slack process's), a ts it did not post is refused. */
  editFromAgent(workspaceId: string, ts: string, text: string): Promise<AgentEditResult>;
  /** Feed one `agent:event` of any workspace; only a `turn-end` of a fil lié workspace posts. */
  onAgentEvent(workspaceId: string, event: { type: string } & Partial<SlackTurnEnd>): void;
  pendingReplies(): number;
}

export function createSlackRoutes(deps: SlackRoutesDeps): SlackRoutes {
  const now = deps.now ?? Date.now;
  const info = deps.info ?? (() => {});
  /** workspace id → the Slack message whose 👀 the next reply swaps (set by start / send). */
  // one entry per demande not yet answered, oldest first — persisted beside the fil lié table (#813 f2: a turn may outlive an app restart)
  const pending = {
    get: (ws: string) => { const l = pendingDemandes(ws); return l.length ? l : undefined; },
    set: (ws: string, list: { ts: string; at: number }[]) => setPendingDemandes(ws, list),
    delete: (ws: string) => setPendingDemandes(ws, []),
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

  /** The ONE gate every state-changing route passes: the feature is on and the author is the configured owner. */
  function ownerGate(body: Record<string, unknown>): { ok: true } | { ok: false; error: string } {
    const s = deps.settings();
    if (!s.enabled || !s.slackUserId) return { ok: false, error: 'bot slack is off' };
    if (body.user !== s.slackUserId) return { ok: false, error: 'not-owner' };
    return { ok: true };
  }

  function parseCommon(body: Record<string, unknown>): { key: string; ts: string; prompt: string } | { error: string } {
    const key = typeof body.key === 'string' ? body.key : '';
    if (!parseFilLieKey(key)) return { error: 'bad key' };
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

  function turnEnded(workspaceId: string, ev: SlackTurnEnd): void {
    const link = findFilLieByWorkspace(workspaceId);
    if (!link) return;
    const stamp = `${ev.seq}@${ev.at}`;
    if (lastTurn.get(workspaceId) === stamp) return; // the same event twice never posts twice
    lastTurn.set(workspaceId, stamp);
    const where = parseFilLieKey(link.key);
    if (!where) return;
    const failed = ev.isError || ev.stopReason === 'interrupted';
    // A reply answers ONE demande from Slack: no entry ⇒ a turn typed in Orchestra, an auto-resume, or the synthetic twin of an interrupt — never a post.
    const owed = pending.get(workspaceId) ?? [];
    const target = owed.shift();
    if (!target) return;
    pending.set(workspaceId, owed);
    const reply = formatSlackReply({
      text: ev.resultText ?? (ev.stopReason === 'interrupted' ? '(interrompu)' : null),
      outcome: failed ? 'failed' : 'ok',
      durationMs: ev.durationMs ?? (target ? now() - target.at : null), // the SDK's own turn clock; else since the demande arrived
      workspaceId,
      mobileBase: deps.mobileBase(),
    });
    push({ id: nextId++, key: link.key, channel: where.channel, ...(where.threadTs ? { threadTs: where.threadTs } : {}), text: reply.text, reaction: reply.reaction, reactionTs: target.ts });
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

  async function sendInto(body: Record<string, unknown>, announce: boolean): Promise<{ ok: boolean; error?: string }> {
    const gate = ownerGate(body);
    if (!gate.ok) return gate;
    const c = parseCommon(body);
    if ('error' in c) return { ok: false, error: c.error };
    const fl = resolveFilLie(c.key);
    if (!fl) return { ok: false, error: 'not linked' };
    if (announce) deps.onDemande?.(now());
    // Every later demande of a fil lié goes through continueFilLie (#814, c6): same workspace / unarchived / re-created when deleted.
    const prompt = deps.threadPrompt ? await deps.threadPrompt({ key: c.key, ts: c.ts, prompt: c.prompt, lastReplyTs: fl.lastReplyTs }) : c.prompt; // #815: the thread's context since the last reply
    const recreating = !starting.has(c.key);
    if (recreating) starting.add(c.key); // a re-created workspace's first turn may end before the fil lié is re-pointed: keep it (earlyTurnEnds)
    try {
      const r = await continueFilLie(c.key, prompt, c.ts);
      if (!r.ok) return { ok: false, error: r.error };
      if (r.how === 'recreated') {
        const early = earlyTurnEnds.get(r.workspaceId);
        earlyTurnEnds.delete(r.workspaceId);
        if (early && now() - early.at < EARLY_TURN_END_MS) turnEnded(r.workspaceId, early.ev);
      }
      return { ok: true };
    } finally {
      if (recreating) starting.delete(c.key);
    }
  }

  configureContinueFilLie({
    resolveFilLie,
    recordFilLie,
    workspaceState: deps.workspaceState,
    unarchive: deps.unarchive,
    send: deps.send,
    create: deps.spawn,
    defaultRepo: () => {
      const d = deps.settings().defaultRepo;
      return d && deps.repos().some((r) => r.path === d) ? d : undefined;
    },
    owe: (id, ts) => pending.set(id, [...(pending.get(id) ?? []), { ts, at: now() }]),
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
          return { ok: true, botToken: t.bot, appToken: t.app, ...(apiBase ? { apiBase } : {}) };
        }
        case '/slack/settings': {
          const s = deps.settings();
          return { ok: true, enabled: s.enabled, slackUserId: s.slackUserId, defaultRepo: s.defaultRepo };
        }
        case '/slack/health': {
          const state = body.state === 'connected' ? 'connected' : 'disconnected';
          const reason = typeof body.reason === 'string' ? body.reason.slice(0, 200) : undefined;
          deps.setHealth(state === 'connected' ? { state } : { state, ...(reason ? { reason } : {}) });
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
          const fl = parseFilLieKey(key) ? resolveFilLie(key) : undefined;
          return { ok: true, linked: !!fl };
        }
        case '/slack/start': {
          const gate = ownerGate(body);
          if (!gate.ok) return gate;
          const c = parseCommon(body);
          if ('error' in c) return { ok: false, error: c.error };
          const repoPath = typeof body.repoPath === 'string' ? body.repoPath : '';
          const repoCheck = checkSlackStartRepo(repoPath, deps.repos());
          if (!repoCheck.ok) return repoCheck;
          if (resolveFilLie(c.key)) return { ok: false, error: 'already linked' };
          if (starting.has(c.key)) return { ok: false, error: 'already starting' };
          deps.onDemande?.(now());
          starting.add(c.key);
          try {
            const task = deps.threadPrompt ? await deps.threadPrompt({ key: c.key, ts: c.ts, prompt: c.prompt }) : c.prompt;
            const res = await deps.spawn({ repoPath, task });
            if (!res.ok || !res.id) return { ok: false, error: res.startError ?? res.error ?? 'spawn failed' };
            recordFilLie(c.key, res.id);
            pending.set(res.id, [{ ts: c.ts, at: now() }]);
            info(`demande slack: workspace ${res.id} started for thread ${c.key}`);
            const early = earlyTurnEnds.get(res.id);
            earlyTurnEnds.delete(res.id);
            if (early && now() - early.at < EARLY_TURN_END_MS) turnEnded(res.id, early.ev);
            return { ok: true, id: res.id };
          } finally {
            starting.delete(c.key);
          }
        }
        case '/slack/send':
          return sendInto(body, true);
        case '/slack/answer': {
          // An owner's non-mention message in a bound fil lié: a pending question may take it; else a DM is an ordinary demande, a thread message is context only.
          const gate = ownerGate(body);
          if (!gate.ok) return gate;
          const c = parseCommon({ ...body, prompt: body.text });
          if ('error' in c) return { ok: false, error: c.error };
          const fl = resolveFilLie(c.key);
          if (!fl) return { ok: false, error: 'not linked' };
          // #817: « last demande » moves only when the message was answered or sent — thread chatter that ran nothing is not a demande.
          if (deps.answerFromSlack) {
            const r = await deps.answerFromSlack({ key: c.key, workspaceId: fl.workspaceId, user: String(body.user), text: c.prompt, ts: c.ts });
            if (r.handled) {
              deps.onDemande?.(now());
              return { ok: true, handled: true };
            }
          }
          if (body.fallbackSend !== true) return { ok: true, handled: false };
          const sent = await sendInto({ ...body, prompt: c.prompt }, false);
          if (sent.ok) deps.onDemande?.(now());
          return { ...sent, handled: false };
        }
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
            const owner = agentPost.workspaceId ?? resolveFilLie(agentPost.key)?.workspaceId;
            if (owner && typeof body.ts === 'string' && SLACK_TS.test(body.ts)) recordAgentPostedTs({ workspaceId: owner, key: agentPost.key, ts: body.ts });
          }
          if (typeof body.ts === 'string' && SLACK_TS.test(body.ts)) agentWaiters.get(id)?.(body.ts);
          agentWaiters.delete(id);
          if (!item.note && typeof body.ts === 'string' && SLACK_TS.test(body.ts)) setFilLieReply(item.key, body.ts);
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
      return () => subscribers.delete(pushMsg);
    },
  };

  return {
    handlers,
    request,
    postNote(key, text) {
      const where = parseFilLieKey(key);
      if (!where) return false;
      push({ id: nextId++, key, channel: where.channel, ...(where.threadTs ? { threadTs: where.threadTs } : {}), text, reaction: 'white_check_mark', reactionTs: '', note: true });
      return true;
    },
    async postFromAgent(workspaceId, text) {
      const s = deps.settings();
      if (!s.enabled) return { ok: false, error: 'bot slack is off in this Orchestra' };
      // The ONE gate: the caller's workspace IS a fil lié (the host-resolved id, never an argument) — an agent it spawned, or any other workspace, has no entry.
      const link = findFilLieByWorkspace(workspaceId);
      if (!link) return { ok: false, error: 'this workspace is not linked to a Slack thread — only the workspace a Slack demande started can post there' };
      const where = parseFilLieKey(link.key);
      if (!where) return { ok: false, error: 'bad fil lié key' };
      const raw = text.trim();
      if (!raw) return { ok: false, error: 'nothing to post: the text is empty' };
      if (raw.length > AGENT_POST_MAX) return { ok: false, error: `the text is too long (${raw.length} > ${AGENT_POST_MAX} characters) — post the outcome, not the log` };
      if (!subscribers.size) return { ok: false, error: 'the Slack process is not running — nothing was posted' };
      const id = nextId++;
      const posted = formatSlackFollowUp({ text: raw, workspaceId, mobileBase: deps.mobileBase() });
      const threadTs = where.threadTs;
      setStoredAgentPosts([...storedAgentPosts(), { id, key: link.key, workspaceId, channel: where.channel, ...(threadTs ? { threadTs } : {}), text: posted, at: now() }]);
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
      push({ id, key: link.key, channel: where.channel, ...(threadTs ? { threadTs } : {}), text: posted, reaction: 'white_check_mark', reactionTs: '', note: true });
      const ts = await confirmed;
      return ts ? { ok: true, ts } : { ok: true, queued: true };
    },
    async editFromAgent(workspaceId, ts, text) {
      const s = deps.settings();
      if (!s.enabled) return { ok: false, error: 'bot slack is off in this Orchestra' };
      // Same gate as the post: the caller's workspace IS a fil lié (host-resolved id) and the channel comes from ITS link, never from an argument.
      const link = findFilLieByWorkspace(workspaceId);
      if (!link) return { ok: false, error: 'this workspace is not linked to a Slack thread — only the workspace a Slack demande started can edit there' };
      const where = parseFilLieKey(link.key);
      if (!where) return { ok: false, error: 'bad fil lié key' };
      if (!SLACK_TS.test(ts)) return { ok: false, error: `bad message ts "${ts.slice(0, 40)}" — pass the value \`orchestra slack reply\` printed after "posted"` };
      if (!wasPostedByAgent(workspaceId, link.key, ts)) return { ok: false, error: "this workspace did not post that message with `orchestra slack reply` in its thread — only those can be edited (never a human's message, the automatic turn reply or another workspace's)" };
      const raw = text.trim();
      if (!raw) return { ok: false, error: 'nothing to post: the text is empty' };
      if (raw.length > AGENT_POST_MAX) return { ok: false, error: `the text is too long (${raw.length} > ${AGENT_POST_MAX} characters) — post the outcome, not the log` };
      if (!subscribers.size) return { ok: false, error: 'the Slack process is not running — nothing was edited' };
      const posted = formatSlackFollowUp({ text: raw, workspaceId, mobileBase: deps.mobileBase() }); // the link `reply` appends is kept
      try {
        await request('update-message', { channel: where.channel, ts, text: posted });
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
      if (findFilLieByWorkspace(workspaceId)) return turnEnded(workspaceId, ev);
      // Not linked (yet): a start in flight may link it a moment later — keep the latest few seconds' worth.
      if (starting.size) {
        earlyTurnEnds.set(workspaceId, { at: now(), ev });
        for (const [id, e] of earlyTurnEnds) if (now() - e.at >= EARLY_TURN_END_MS) earlyTurnEnds.delete(id);
      }
    },
    pendingReplies: () => outbox.length,
  };
}
