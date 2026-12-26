// Écoute Slack (#1075): the ONE way a message wakes an agent — a host turn carrying it (never the human's origin), behind the Pause and
// Admission gates, resuming a Veille'd agent (`start`). A workspace is woken once per channel+ts, and `lastDeliveredTs` moves only after
// the turn started. A running turn is waited out, so all the workspace received goes in the NEXT one; a turn held, refused or thrown
// away unrun is retried until its écoute closes. Electron-free: the host injects the gates.

import { buildSlackListeningPrompt, type SlackListening, type SlackListeningItem } from '../shared/slack-listening.ts';
import { compareTs } from '../shared/slack-thread-prompt.ts';
import { closeSlackListening, listSlackListenings, recordSlackListeningDelivered } from './slack-listening.ts';

export type SlackListeningDelivery = 'delivered' | 'held' | 'failed';

export interface SlackListeningTurnDeps {
  workspaceState(workspaceId: string): 'live' | 'archived' | 'gone';
  /** A fleet Pause refuses an automatic turn of this workspace. */
  paused(workspaceId: string): boolean;
  /** Admission: true = the start is held for memory and `retry` runs when its turn comes. */
  heldForMemory(workspaceId: string, retry: () => Promise<unknown>): Promise<boolean>;
  /** Start (or resume) the session and queue `text` as its next turn, automatic origin. True once that turn STARTED; false = refused or thrown away unrun. */
  start(workspaceId: string, text: string): Promise<boolean>;
  /** Identity of the turn running now, null when idle. */
  runningTurn(workspaceId: string): string | null;
  /** A wake failed (feature report). */
  onFailed(): void;
  log(line: string): void;
  /** How often a held wake is tried again (a Pause has no release callback). */
  heldRetryMs?: number;
  /** First delay before a refused or thrown-away wake is tried again; it doubles up to {@link RETRY_MAX_MS}. */
  retryMs?: number;
  busyPollMs?: number;
}

const HELD_RETRY_MS = 5_000;
const RETRY_MS = 2_000;
const RETRY_MAX_MS = 10 * 60_000;
const BUSY_POLL_MS = 250;
const ACCEPTED_MAX = 1_000;

let deps: SlackListeningTurnDeps | null = null;
/** `workspace:channel:ts` already in an accepted turn (two écoutes of one workspace on one message wake it once). */
const accepted = new Set<string>();
/** Deliveries of one workspace run one after the other. */
const chains = new Map<string, Promise<unknown>>();
/** Messages taken and not yet in an accepted turn, per écoute. */
const pending = new Map<string, Map<string, SlackListeningItem>>();
/** Workspaces whose flush loop is running. */
const flushing = new Set<string>();
/** The one retry armed per workspace, and how many refusals in a row it has had. */
const timers = new Map<string, NodeJS.Timeout>();
const refusals = new Map<string, number>();
const countedFailures = new Set<string>();

export function configureSlackListeningTurn(next: SlackListeningTurnDeps | null): void {
  deps = next;
  accepted.clear();
  chains.clear();
  pending.clear();
  flushing.clear();
  refusals.clear();
  countedFailures.clear();
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}

/** What one écoute puts in a turn. */
type Share = { ecouteId: string; messages: SlackListeningItem[] };

const keyOf = (e: SlackListening, m: SlackListeningItem): string => `${e.workspaceId}:${m.channel ?? e.channel}:${m.ts}`;
/** A queued message of one écoute: a direct message has its own conversation. */
const queuedAs = (m: SlackListeningItem): string => `${m.channel ?? ''}:${m.ts}`;

/** ONE turn carrying the shares of one workspace's écoutes, oldest message first. */
async function deliverNow(workspaceId: string, shares: Share[]): Promise<SlackListeningDelivery> {
  const d = deps;
  if (!d) return 'failed';
  const open = listSlackListenings(workspaceId);
  const claimed = new Set<string>();
  const parts: { ecoute: SlackListening; newest?: string; newestPrivate?: string; toSend: SlackListeningItem[] }[] = [];
  for (const share of shares) {
    const ecoute = open.find((e) => e.id === share.ecouteId);
    if (!ecoute) continue;
    const floorOf = (m: SlackListeningItem): string | undefined => (m.dm ? ecoute.lastPrivateTs : ecoute.lastDeliveredTs);
    const fresh = share.messages.filter((m) => !(floorOf(m) && compareTs(m.ts, floorOf(m)!) <= 0)).sort((a, b) => compareTs(a.ts, b.ts));
    if (!fresh.length) continue;
    const toSend = fresh.filter((m) => !accepted.has(keyOf(ecoute, m)) && !claimed.has(keyOf(ecoute, m)));
    for (const m of toSend) claimed.add(keyOf(ecoute, m));
    parts.push({ ecoute, newest: fresh.filter((m) => !m.dm).at(-1)?.ts, newestPrivate: fresh.filter((m) => m.dm).at(-1)?.ts, toSend });
  }
  if (!open.some((e) => shares.some((s) => s.ecouteId === e.id))) return 'failed'; // closed meanwhile
  const record = (): void => {
    for (const p of parts) {
      if (p.newest) recordSlackListeningDelivered(p.ecoute.id, p.newest);
      if (p.newestPrivate) recordSlackListeningDelivered(p.ecoute.id, p.newestPrivate, true);
    }
  };
  if (!claimed.size) {
    record();
    return 'delivered';
  }
  if (d.workspaceState(workspaceId) !== 'live') {
    for (const e of open) closeSlackListening(e.id); // an archive / delete that did not close them (an older build): nothing left to wake
    return 'failed';
  }
  if (d.paused(workspaceId)) return 'held';
  if (await d.heldForMemory(workspaceId, () => flush(workspaceId))) return 'held';
  const stillOpen = new Set(listSlackListenings(workspaceId).map((e) => e.id)); // closed while the gate was asked
  const sent = parts.filter((p) => stillOpen.has(p.ecoute.id) && p.toSend.length);
  if (!sent.length) return 'failed';
  // Oldest first ACROSS the listened places (#1077): one prompt per run of messages of the same écoute.
  const runs: { ecoute: SlackListening; messages: SlackListeningItem[] }[] = [];
  for (const { ecoute, m } of sent.flatMap((p) => p.toSend.map((m) => ({ ecoute: p.ecoute, m }))).sort((a, b) => compareTs(a.m.ts, b.m.ts))) {
    const last = runs[runs.length - 1];
    if (last?.ecoute.id === ecoute.id) last.messages.push(m);
    else runs.push({ ecoute, messages: [m] });
  }
  let ok = false;
  try {
    ok = await d.start(workspaceId, runs.map((r) => buildSlackListeningPrompt(r.ecoute, r.messages)).join('\n\n'));
  } catch (e) {
    d.log(`slack écoute of ${workspaceId}: the turn was refused: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
  }
  const keys = sent.flatMap((p) => p.toSend.map((m) => keyOf(p.ecoute, m)));
  if (!ok) {
    if (d.paused(workspaceId)) return 'held'; // a Pause landed between the gate and the send
    const uncounted = keys.filter((k) => !countedFailures.has(k));
    if (uncounted.length) d.onFailed();
    for (const k of uncounted) countedFailures.add(k);
    return 'failed';
  }
  for (const k of keys) accepted.add(k);
  for (const k of accepted) {
    if (accepted.size <= ACCEPTED_MAX) break;
    accepted.delete(k);
  }
  record();
  return 'delivered';
}

function serialized(workspaceId: string, shares: Share[]): Promise<SlackListeningDelivery> {
  const run = (chains.get(workspaceId) ?? Promise.resolve()).then(() => deliverNow(workspaceId, shares));
  chains.set(
    workspaceId,
    run.catch(() => {}),
  );
  return run;
}

/** ONE host turn carrying `messages` (oldest first) to the écoute's workspace. */
export function deliverSlackListening(ecouteId: string, messages: SlackListeningItem[]): Promise<SlackListeningDelivery> {
  const workspaceId = listSlackListenings().find((e) => e.id === ecouteId)?.workspaceId;
  return workspaceId ? serialized(workspaceId, [{ ecouteId, messages }]) : Promise.resolve('failed');
}

/** Waits out the turn running NOW (not the ones after it: a busy agent must not starve the écoute). */
async function turnOver(workspaceId: string): Promise<void> {
  const at = deps?.runningTurn(workspaceId) ?? null;
  while (at !== null && deps?.runningTurn(workspaceId) === at) await new Promise<void>((r) => void setTimeout(r, deps?.busyPollMs ?? BUSY_POLL_MS));
}

/** What the workspace's open écoutes still owe; what a closed one had not delivered is dropped with it. */
function owedBy(workspaceId: string): Share[] {
  const open = new Set(listSlackListenings().map((e) => e.id));
  for (const id of pending.keys()) if (!open.has(id)) pending.delete(id);
  return listSlackListenings(workspaceId).flatMap((e) => {
    const messages = [...(pending.get(e.id)?.values() ?? [])];
    return messages.length ? [{ ecouteId: e.id, messages }] : [];
  });
}

function retryLater(workspaceId: string, delivery: 'held' | 'failed'): void {
  if (timers.has(workspaceId)) return;
  let delay = deps?.heldRetryMs ?? HELD_RETRY_MS;
  if (delivery === 'failed') {
    const n = refusals.get(workspaceId) ?? 0;
    refusals.set(workspaceId, n + 1);
    delay = Math.min((deps?.retryMs ?? RETRY_MS) * 2 ** n, RETRY_MAX_MS);
  }
  const t = setTimeout(() => {
    timers.delete(workspaceId);
    void flush(workspaceId);
  }, delay);
  t.unref?.();
  timers.set(workspaceId, t);
}

async function flush(workspaceId: string): Promise<void> {
  if (flushing.has(workspaceId)) return; // the running loop picks the new message up
  flushing.add(workspaceId);
  try {
    while (owedBy(workspaceId).length) {
      await turnOver(workspaceId);
      const shares = owedBy(workspaceId); // everything received while that turn ran
      if (!shares.length) break;
      const r = await serialized(workspaceId, shares);
      if (r !== 'delivered') {
        if (owedBy(workspaceId).length) retryLater(workspaceId, r);
        break;
      }
      refusals.delete(workspaceId);
      for (const share of shares) for (const m of share.messages) pending.get(share.ecouteId)?.delete(queuedAs(m));
    }
  } catch (e) {
    deps?.log(`slack écoute of ${workspaceId}: delivery failed: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`);
  } finally {
    flushing.delete(workspaceId);
  }
}

/** A message an écoute took: deliver it now, with whatever the workspace's écoutes still owe. */
export function wakeSlackListening(ecouteId: string, message: SlackListeningItem): void {
  const workspaceId = listSlackListenings().find((e) => e.id === ecouteId)?.workspaceId;
  if (!workspaceId) return;
  const queue = pending.get(ecouteId) ?? new Map<string, SlackListeningItem>();
  queue.set(queuedAs(message), message);
  pending.set(ecouteId, queue);
  // In a microtask: a message matched by several écoutes is in all their queues before the first turn is built.
  queueMicrotask(() => void flush(workspaceId));
}
