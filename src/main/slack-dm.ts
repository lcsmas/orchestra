// #819 — a direct message to the bot slack is a fil lié: the same start / continue / reply as a channel thread.
// Electron-free; every dependency is a port, wired to #813/#814's real names (decideSlackEvent, filLieKey,
// resolveFilLie, continueFilLie, POST /slack/start) by the Slack host.

/** The raw Slack `message` event of a DM (channel_type "im"), as Socket Mode delivers it. */
export interface SlackDmEvent {
  type?: string;
  channel_type?: string;
  subtype?: string;
  bot_id?: string;
  user?: string;
  team?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
  text?: string;
  retry_attempt?: number;
}

export interface SlackDmSettings { slackUserId: string; defaultRepo: string }

export type SlackDecision = { kind: 'start' | 'send' | 'answer' | 'ephemeral-note' | 'ignore'; [k: string]: unknown };

export interface SlackDmDeps {
  settings: () => SlackDmSettings;
  /** #813 decideSlackEvent — the ONLY owner check (c1); this module never compares users itself. */
  decide: (event: SlackDmEvent, settings: SlackDmSettings) => SlackDecision;
  /** #813 filLieKey({team, channel}) — a DM is keyed by its channel alone (c2). */
  filLieKey: (k: { team: string; channel: string; threadTs?: string }) => string;
  /** #813 resolveFilLie (c2). */
  resolveFilLie: (key: string) => { workspaceId: string; lastReplyTs?: string } | undefined;
  /** #813 POST /slack/start — first demande of a fil lié. */
  start: (req: { key: string; repoPath: string; prompt: string; ts: string }) => Promise<{ ok: true; id: string } | { ok: false; error: string }>;
  /** #814 continueFilLie (c6) — every later demande. */
  continueFilLie: (key: string, prompt: string, ts: string) => Promise<{ ok: boolean; workspaceId?: string; error?: string }>;
  /** #818 — optional: an owner's DM that answers a pending question. */
  answer?: (key: string, text: string, ts: string) => Promise<unknown>;
  react: (channel: string, ts: string, name: string) => Promise<void>;
  unreact: (channel: string, ts: string, name: string) => Promise<void>;
  /** A plain message at the TOP LEVEL of the DM channel (no thread_ts: the DM is the fil lié). */
  postDm: (channel: string, text: string) => Promise<void>;
}

export const DM_REFUSAL = (ownerId: string) => `Ce bot n'agit que pour <@${ownerId}> — rien n'a été lancé.`;

/** A DM from a person: not a bot, not an edit/delete/join notice, with text. Our own replies and edits must never loop back in. */
export function isPersonDm(ev: SlackDmEvent): ev is SlackDmEvent & { user: string; channel: string; ts: string; text: string } {
  return ev.type === 'message' && ev.channel_type === 'im' && (!ev.subtype || ev.subtype === 'file_share') && !ev.bot_id
    && !!ev.user && !!ev.channel && !!ev.ts && typeof ev.text === 'string' && ev.text.trim() !== '';
}

export interface SlackDmHandler { handle(ev: SlackDmEvent): Promise<void> }

const quiet = async (f: () => Promise<unknown> | undefined) => { try { await f(); } catch { /* best effort: a Slack hiccup never loses a demande */ } };

export function createSlackDmHandler(deps: SlackDmDeps): SlackDmHandler {
  const seen = new Set<string>(); // Socket Mode redelivers an unacked event: one DM = one demande
  const chains = new Map<string, Promise<void>>(); // per fil lié: two quick DMs never both start, and they keep their order
  const serial = (key: string, job: () => Promise<void>) => {
    const run = (chains.get(key) ?? Promise.resolve()).then(job);
    const tail = run.catch(() => {});
    chains.set(key, tail);
    void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return run;
  };
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
  return {
    async handle(ev) {
      if (!isPersonDm(ev)) return;
      const dedupe = `${ev.channel}:${ev.ts}`;
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      if (seen.size > 2000) seen.delete(seen.values().next().value as string);

      const settings = deps.settings();
      const decision = deps.decide(ev, settings);
      if (decision.kind === 'ignore') return;
      if (decision.kind === 'ephemeral-note') { // a colleague's DM: a plain reply in THEIR DM, nothing runs
        await quiet(() => deps.postDm(ev.channel, DM_REFUSAL(settings.slackUserId)));
        return;
      }
      const key = deps.filLieKey({ team: ev.team ?? '', channel: ev.channel });
      if (decision.kind === 'answer') { await quiet(() => deps.answer?.(key, ev.text, ev.ts)); return; }
      // start | send: the owner's demande; the fil lié table (not the event) says whether it starts or continues
      // the decision may carry the parsed repo / cleaned prompt (#816); otherwise the default repo and the raw text
      const prompt = str(decision.prompt) ?? ev.text;
      const repoPath = str(decision.repoPath) ?? settings.defaultRepo;
      await serial(key, async () => {
        await quiet(() => deps.react(ev.channel, ev.ts, 'eyes'));
        const fail = async (error: string) => {
          await quiet(() => deps.unreact(ev.channel, ev.ts, 'eyes'));
          await quiet(() => deps.react(ev.channel, ev.ts, 'x'));
          await quiet(() => deps.postDm(ev.channel, `Échec : ${error}`));
        };
        try {
          if (deps.resolveFilLie(key)) {
            const r = await deps.continueFilLie(key, prompt, ev.ts);
            if (!r.ok) await fail(r.error ?? 'envoi impossible');
          } else {
            const r = await deps.start({ key, repoPath, prompt, ts: ev.ts });
            if (!r.ok) await fail(r.error);
          }
        } catch (e) {
          await fail(e instanceof Error ? e.message : String(e));
        }
      });
    },
  };
}
