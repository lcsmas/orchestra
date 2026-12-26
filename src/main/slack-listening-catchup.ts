// Écoute Slack catch-up (#1077): after a gap (sleep, outage, restart) each listened place is read again from the last delivered message,
// and what was missed takes the SAME match + wake as a live message — slack-listening-turn.ts owns the gates, the retry and `lastDeliveredTs`.
// Electron-free: the open écoutes, the Slack read and the wake are injected.

import { parseSlackListeningPrompt, slackListeningFloor, SLACK_PRIVATE_PLACE, type SlackListening, type SlackListenedMessage } from '../shared/slack-listening.ts';
import { compareTs } from '../shared/slack-thread-prompt.ts';
import { listSlackListenings } from './slack-listening.ts';

export interface SlackListeningCatchupDeps {
  /** The open écoutes of live workspaces. */
  list: () => SlackListening[];
  /** The Slack process's `read-since`: every message of the place since `oldest`, and (#1082) what each of `dm` wrote the owner since theirs. */
  /** `channelRead`: the listened place was already read, only the private conversations (`dm`) are still asked. */
  read: (place: { team: string; channel: string; threadTs?: string; oldest: string; dm: { user: string; oldest: string }[]; channelRead?: true }) => Promise<{ messages: SlackListenedMessage[]; failed?: Partial<Record<Part, string>> }>;
  /** Wake this écoute with the message, when it matches. */
  wake: (ecoute: SlackListening, message: SlackListenedMessage) => void;
  info?: (line: string) => void;
}

export interface SlackListeningCatchup {
  /** The Slack socket (re)connected: every listened place is read again. */
  connected(): void;
  /** A live message for an écoute not read again yet: kept (true), so it cannot be delivered before the missed ones and hide them. */
  hold(ecouteId: string, message: SlackListenedMessage): boolean;
  stop(): void;
}

/** #1082: the listened place and the owner's direct conversations: read, held and retried apart. */
type Part = 'channel' | 'private';
const partOf = (m: SlackListenedMessage): Part => (m.dm ? 'private' : 'channel');
interface Behind {
  held: Map<string, SlackListenedMessage>;
  done: Set<Part>;
}

const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/** Where each person's direct messages are read again from: the last private delivery or the opening, never before they were awaited. */
function privateFloors(e: SlackListening): { user: string; oldest: string }[] {
  const floor = slackListeningFloor(e, true);
  return e.awaited.map((a) => {
    const since = a.since ? (a.since / 1000).toFixed(6) : floor;
    return { user: a.id, oldest: compareTs(since, floor) > 0 ? since : floor };
  });
}

/** An écoute turn the host never accepted: its owner brings it again (the turn module's retry, or the re-read after a restart), so a
 *  pending-prompt replay of it would wake twice. */
export function isUnacceptedSlackListeningTurn(workspaceId: string, turnText: string): boolean {
  const items = parseSlackListeningPrompt(turnText);
  if (!items) return false;
  const open = listSlackListenings(workspaceId);
  return !items.every((m) => {
    const dm = m.place.startsWith(SLACK_PRIVATE_PLACE);
    return open.some((e) => {
      const floor = dm ? e.lastPrivateTs : e.lastDeliveredTs;
      return m.place.includes(dm ? `écoute ${e.id}` : e.channel) && !!floor && compareTs(m.ts, floor) <= 0;
    });
  });
}

export function createSlackListeningCatchup(d: SlackListeningCatchupDeps): SlackListeningCatchup {
  /** Écoutes still to be read again. A new gap replaces the entry, which voids a read already in flight. */
  const behind = new Map<string, Behind>();
  let running = false;
  let failures = 0;
  let timer: NodeJS.Timeout | undefined;

  async function pass(): Promise<void> {
    if (running) return; // the running loop picks the new entries up
    running = true;
    clearTimeout(timer);
    const failed = new Set<string>();
    try {
      for (;;) {
        const open = d.list();
        for (const id of behind.keys()) if (!open.some((e) => e.id === id)) behind.delete(id);
        const todo = open.filter((e) => behind.has(e.id) && !failed.has(e.id));
        if (!todo.length) break;
        // All the places of one workspace are read before any wake: what they missed goes in ONE turn. One read at a time (rate limit).
        const read: { id: string; entry: Behind; messages: SlackListenedMessage[]; failed: Partial<Record<Part, string>> }[] = [];
        for (const e of todo.filter((x) => x.workspaceId === todo[0].workspaceId)) {
          const entry = behind.get(e.id);
          if (!entry) continue;
          try {
            const r = await d.read({ team: e.team, channel: e.channel, ...(e.threadTs ? { threadTs: e.threadTs } : {}), oldest: slackListeningFloor(e), dm: entry.done.has('private') ? [] : privateFloors(e), ...(entry.done.has('channel') ? { channelRead: true as const } : {}) });
            for (const why of Object.values(r.failed ?? {}) as string[]) d.info?.(`slack écoute ${e.id}: read failed: ${why.slice(0, 200)}`);
            read.push({ id: e.id, entry, messages: r.messages, failed: r.failed ?? {} });
          } catch (err) {
            failed.add(e.id);
            d.info?.(`slack écoute ${e.id}: read failed: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
          }
        }
        for (const r of read) {
          const e = d.list().find((x) => x.id === r.id);
          if (!e || behind.get(r.id) !== r.entry) continue;
          for (const part of ['channel', 'private'] as const) if (!r.failed[part]) r.entry.done.add(part);
          if (r.entry.done.size === 2) behind.delete(r.id);
          else failed.add(r.id);
          const held = [...r.entry.held].filter(([, m]) => r.entry.done.has(partOf(m)));
          for (const [key] of held) r.entry.held.delete(key);
          // `conversations.replies` always returns the thread's root: a READ message at or before the floor is not a missed one.
          const private_ = new Map(privateFloors(e).map((p) => [p.user, p.oldest]));
          const again = r.messages.filter((m) => compareTs(m.ts, m.dm ? (private_.get(m.user) ?? private_.get(m.botId ?? '') ?? slackListeningFloor(e, true)) : slackListeningFloor(e)) > 0);
          for (const m of [...again, ...held.map(([, m]) => m)].sort((a, b) => compareTs(a.ts, b.ts))) d.wake(e, m);
        }
      }
    } finally {
      running = false;
    }
    if (!behind.size) {
      failures = 0;
      return;
    }
    timer = setTimeout(() => void pass(), Math.min(RETRY_MS * 2 ** failures++, RETRY_MAX_MS));
    timer.unref?.();
  }

  return {
    connected() {
      failures = 0;
      // synchronously: a live message right after this call is already held
      for (const e of d.list()) behind.set(e.id, { held: behind.get(e.id)?.held ?? new Map(), done: new Set() });
      void pass();
    },
    hold(ecouteId, message) {
      const entry = behind.get(ecouteId);
      if (!entry || entry.done.has(partOf(message))) return false;
      entry.held.set(`${message.channel}:${message.ts}`, message);
      return true;
    },
    stop() {
      behind.clear();
      clearTimeout(timer);
    },
  };
}
