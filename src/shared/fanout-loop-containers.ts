// #753 rule 2 — a member that WAITS holds no container. ON-1 (v0.5.408): the implementers of NMC-6507 / NMC-6508 waited 2+ hours on their upstreams with their database stacks up (4 containers, 8 CPU reserved), and the Docker
// relay's host-wide CPU budget refused the reviewer of NMC-6512 its own Postgres + Redis. CHOICE: the loop asks a waiting member to stop the containers it started (and counts it), rather than running one shared DB stack per run —
// the loop knows no project's compose file, ports, schema or migration order, and a shared stack makes members' test databases race each other; a member that waits needs none of its stack, and starts it again when its turn comes.
// The rule: a member whose ticket has been in a WAIT (its upstream is not merged, it waits for a CONNECT, its nomination is not read) for `containerGraceMs`, whose session is idle and that holds attributed containers (`FleetPort.containersOf`),
// gets ONE order to stop them; if still holding them `containerSettleMs` later it is asked ONCE more and the journal says so. Every step is a typed `containers` event; `fanout audit` counts them. Unknown (`containersOf` absent / null) is never "holding".
import type { LoopCtx } from './fanout-loop.ts';
import type { LoopState } from './fanout-loop-side.ts';
import { withLoop } from './fanout-loop-side.ts';
import { busWakePending } from './fanout-loop-deliver.ts';

/** A wait must have lasted this long before the member is asked (a transient « the loop reads the nominated head » is no wait). */
export const DEFAULT_CONTAINER_GRACE_MS = 5 * 60_000;
/** After the ask, the member has this long to stop its containers before the journal says they are STILL held (and the ask is repeated once). */
export const DEFAULT_CONTAINER_SETTLE_MS = 10 * 60_000;
export const CONTAINER_ASKS_MAX = 2;

export type ContainerWait = 'connect' | 'upstream' | 'nomination';
/** What a ticket's turn says about the implementer waiting: the turn of `fanout-loop.ts#turnOf`, read as a class — null = the implementer owes a move, or the wait is not one of these. */
export function containerWaitOf(turn: string): ContainerWait | null {
  if (/^waits for CONNECT/.test(turn)) return 'connect';
  if (/^the upstream ticket/.test(turn)) return 'upstream';
  if (/^the loop \((reads the nominated head|opens the PR)\)/.test(turn)) return 'nomination';
  return null;
}

export function renderContainersOrder(i: { ticket: string; wait: ContainerWait; held: number; again: boolean }): string {
  const why = i.wait === 'upstream' ? 'your upstream is not merged yet' : i.wait === 'connect' ? 'you wait for the CONNECT of your upstream' : 'your nomination is not read yet';
  return [
    `STOP YOUR CONTAINERS ${i.ticket}`,
    `${i.ticket}: ${why} — you have nothing to run until the loop gives you the move, and the host counts ${i.held} container(s) of yours against the run's CPU and memory budget${i.again ? ' (you were asked before and they are still up)' : ''}.`,
    'Stop them now: `docker compose down` in the stack you started (or `docker stop` / `docker rm` the ones you started). Do NOT touch anything else, and do not start them again until the loop sends you a move (a CONNECT, a correction, a review). Then stop — no message needed.',
  ].join('\n');
}

const mins = (ms: number): number => Math.round(ms / 60_000);

/** The pass: for every active ticket with a live implementer, read the wait it is in and the containers it holds; ask, count, and say it. Called by the `end` step next to the watch (never a step of its own: LOOP_STEPS is pinned). */
export async function stepContainers(ctx: LoopCtx, h: { turnOf: (s: LoopState, id: string) => string }): Promise<void> {
  const { deps } = ctx;
  if (!deps.fleet.containersOf) return; // a port that cannot count containers: the rule is not in force (never a guess)
  const graceMs = deps.options.containerGraceMs ?? DEFAULT_CONTAINER_GRACE_MS, settleMs = deps.options.containerSettleMs ?? DEFAULT_CONTAINER_SETTLE_MS;
  const was = ctx.step;
  ctx.step = 'containers';
  const set = (id: string, rec: NonNullable<LoopState['loop']['freed']>[string] | null): void => { ctx.update((x) => { const { [id]: _o, ...rest } = x.loop.freed ?? {}; return withLoop(x, { ...x.loop, freed: rec ? { ...rest, [id]: rec } : rest }); }); };
  for (const id of (ctx.st().plan?.tickets ?? [])) await ctx.guard(`${id} containers`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    const rec = s.loop.freed?.[id];
    if (!t || t.status === 'merged' || t.status === 'dropped' || t.status === 'parked' || !t.implementer || !deps.fleet.live(t.implementer)) { if (rec) set(id, null); return; }
    const ws = t.implementer;
    const wait = containerWaitOf(h.turnOf(s, id));
    if (!wait) { if (rec) set(id, null); return; } // its turn: the stack is its to run
    const held = deps.fleet.containersOf!(ws);
    if (held === null) return; // unknown is never "holding"
    const now = deps.now();
    if (!rec || rec.wait !== wait) { set(id, { wait, since: now, held, asks: 0 }); return; } // a new wait episode starts its own clock
    const waited = Date.parse(now) - Date.parse(rec.since);
    if (held === 0) {
      if (rec.askedAt && !rec.freedAt) {
        set(id, { ...rec, freedAt: now });
        ctx.event({ kind: 'containers', ticket: id, actor: ws, reason: 'freed', wait, held: rec.held, afterMin: mins(Date.parse(now) - Date.parse(rec.askedAt)) });
      }
      return;
    }
    if (rec.freedAt) { set(id, { ...rec, held, freedAt: undefined, askedAt: undefined, lastAskAt: undefined, stillAt: undefined }); return; } // it started them again while still waiting: a new ask is due after the grace again
    const idle = deps.fleet.idleFor?.(ws) ?? null;
    const ready = idle !== null && !busWakePending(ctx, ws); // a turn running / queued for it: the ask goes out when its session is idle
    let cur = rec;
    if (cur.askedAt) {
      if (Date.parse(now) - Date.parse(cur.lastAskAt ?? cur.askedAt) < settleMs) return; // inside its settle time
      if (!cur.stillAt) { cur = { ...cur, held, stillAt: now }; set(id, cur); ctx.event({ kind: 'containers', ticket: id, actor: ws, reason: 'still-held', wait, held, afterMin: mins(Date.parse(now) - Date.parse(cur.askedAt!)) }); }
      if (cur.asks >= CONTAINER_ASKS_MAX) return; // asked twice: the journal said it, the audit counts it, nothing more is sent
    } else if (waited < graceMs) return;
    if (!ready) return;
    const again = !!cur.askedAt;
    await deps.fleet.wake(ws, renderContainersOrder({ ticket: id, wait, held, again }));
    set(id, { ...cur, held, askedAt: cur.askedAt ?? now, lastAskAt: now, asks: cur.asks + 1 });
    ctx.did(`${id}: ${ws} waits (${wait}) holding ${held} container(s) — asked to stop them${again ? ' again' : ''}`, { kind: 'containers', ticket: id, actor: ws, reason: 'asked', wait, held, waitedMin: mins(waited), n: cur.asks + 1 });
  });
  ctx.step = was;
}
