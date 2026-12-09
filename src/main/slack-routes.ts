// Bot slack — main's operations (#813). Served ONLY on the private fd-3 channel main hands the Slack process (never the hooks socket
// every local agent can reach: `/slack/start` and `/slack/send` run a prompt in bypassPermissions with the human's origin). Main
// RE-CHECKS everything the process sends — the owner, the shape, the registered repo — it never trusts the process's decision.
// Electron-free (every effect is injected) so `node --test` drives the real guards, the real fil lié table and the real Slack process.

import { parseFilLieKey, formatSlackReply } from '../shared/slack-core.ts';
import type { SlackBotHealth, SlackBotSettings } from '../shared/slack-bot.ts';
import { checkSlackStartRepo, type SlackRepoRow } from '../shared/slack-repo.ts';
import { findFilLieByWorkspace, pendingDemandes, recordFilLie, resolveFilLie, setFilLieReply, setPendingDemandes } from './slack-fil-lie.ts';
import type { RpcHandlers } from '../shared/acces-mobile-rpc.ts';

const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;
export const SLACK_PROMPT_MAX = 32_000;
/** A turn end seen before its workspace was linked (the spawn returns around the first output) is kept this long. */
const EARLY_TURN_END_MS = 60_000;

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
}

export interface SlackRoutesDeps {
  settings: () => SlackBotSettings;
  tokens: () => Promise<{ bot?: string; app?: string }>;
  /** Every registered repo with whether it has a default Compte (`projectSlackRepos`): the repo step (#816) and the re-check of `/slack/start`. */
  repos: () => readonly SlackRepoRow[];
  /** THE human-click spawn path (`dispatchSpawnRequest({…, origin:'human'})`): top-level, repo's Compte, default model + effort. */
  spawn: (input: { repoPath: string; task: string }) => Promise<{ ok: boolean; id?: string; error?: string; startError?: string }>;
  /** The composer's send (`sdkSend(…, 'human')`). */
  send: (workspaceId: string, text: string) => Promise<void>;
  /** The workspace exists and is not archived. */
  live: (workspaceId: string) => boolean;
  mobileBase: () => string;
  apiBase?: () => string | undefined;
  setHealth: (h: SlackBotHealth) => void;
  /** An OWNER event reached `/slack/start`, `/slack/send` or `/slack/answer` (after the owner gate): « last demande » for Settings (#817). */
  onDemande?: (at: number) => void;
  /** #818: offer an owner's thread message to a pending question. `handled: true` = it answered one (nothing else runs). Absent ⇒ never handled. */
  answerFromSlack?: (input: { key: string; workspaceId: string; text: string; ts: string }) => Promise<{ handled: boolean }> | { handled: boolean };
  info?: (line: string) => void;
  now?: () => number;
}

export interface SlackRoutes {
  handlers: RpcHandlers;
  /** main → the Slack process: run `op` there and wait for its answer (`/slack/response`). Rejects when no process is attached or on timeout. */
  request(op: string, body: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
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

  async function sendInto(body: Record<string, unknown>, announce: boolean): Promise<{ ok: boolean; error?: string }> {
    const gate = ownerGate(body);
    if (!gate.ok) return gate;
    const c = parseCommon(body);
    if ('error' in c) return { ok: false, error: c.error };
    const fl = resolveFilLie(c.key);
    if (!fl) return { ok: false, error: 'not linked' };
    if (!deps.live(fl.workspaceId)) return { ok: false, error: 'unknown or archived workspace' };
    if (announce) deps.onDemande?.(now());
    const entry = { ts: c.ts, at: now() };
    pending.set(fl.workspaceId, [...(pending.get(fl.workspaceId) ?? []), entry]);
    try {
      await deps.send(fl.workspaceId, c.prompt);
      return { ok: true };
    } catch (e) {
      const rest = (pending.get(fl.workspaceId) ?? []).filter((x) => x.ts !== entry.ts); // by ts: the table hands back copies
      if (rest.length) pending.set(fl.workspaceId, rest);
      else pending.delete(fl.workspaceId);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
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
            const res = await deps.spawn({ repoPath, task: c.prompt });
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
          deps.onDemande?.(now());
          if (deps.answerFromSlack) {
            const r = await deps.answerFromSlack({ key: c.key, workspaceId: fl.workspaceId, text: c.prompt, ts: c.ts });
            if (r.handled) return { ok: true, handled: true };
          }
          if (body.fallbackSend !== true) return { ok: true, handled: false };
          const sent = await sendInto({ ...body, prompt: c.prompt }, false);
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
          if (typeof body.ts === 'string' && SLACK_TS.test(body.ts)) setFilLieReply(item.key, body.ts);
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
    request(op, body, timeoutMs = 20_000) {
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
