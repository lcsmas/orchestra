// #771 — every non-terminal ticket state has a NAMED ACTOR and a DEADLINE, checked on every pass, and ONE ladder for all of them (series-15 stalls #751 / #753 / #756: the loop read progress from indirect signals and some states had no exit).
//  • `TURN_STATES` is the machine: `turnClassify` (fanout-loop.ts) returns one of them for every open ticket; `STATE_RULES` is exhaustive over it (the compiler and `fanout-loop-ladder.test.ts` refuse a state with no actor or no deadline).
//  • Deadlines: `watchMs` (default 20 min, the p90 of a reviewer / correction step in the series-15 journals) × a per-state weight (a rebuild or a full CI run is heavier); `LoopOptions.deadlinesMin` overrides one state; `watchMs: 0` = off.
//  • Any sign of life of the actor extends the deadline (a running / queued turn, a test process, a bus message, a CI check that moved, an Admission hold); only full silence past it fires.
//  • The ladder, one rung per deadline of silence: ask (« where are you? » + what the state names, one message) → replace the actor → park with the state, the actor and its last statement. An actor that is the loop goes straight to the park; a CI NEVER does (#823: its moves are life, a red is the implementer's `ci-red`, a frozen one is re-delivered + a person told once);
//    a wait on another ticket (an upstream, an open point) is delegated to that ticket's own clock. Every rung is a typed `ladder` event (field `act`: the journal's own `step` is the loop step) (`fanout audit` counts them). A state change starts the ladder again.
import { portsOf } from './fanout-repos.ts';
import type { LoopCtx } from './fanout-loop.ts';
import type { LoopState } from './fanout-loop-side.ts';
import { readLoopState, withLoop } from './fanout-loop-side.ts';
import { head12 } from './fanout-loop-events.ts';
import { idleNow, withPreface } from './fanout-loop-idle.ts';
import { busWakePending, receiptOf } from './fanout-loop-deliver.ts';
import { batchTextOf } from './fanout-loop-corrections.ts';
import { ciAwaited } from './fanout-loop-ci-preread.ts';
import { countsThrough, reviewOn } from './fanout-record.ts';
import { parkTicket, type TicketStatus } from './fanout-state.ts';
import { CI_REDELIVER_MAX } from './fanout-loop-ci-missing.ts';
import { cutKinds } from './fanout-ci-cut.ts';
import { requiredFor } from './fanout-loop-ci.ts';

/** Every state a non-terminal ticket can be in, by whose move it is (`turnOf`'s answer, as a key). */
export const TURN_STATES = ['start', 'implementing', 'nominated-read', 'nomination', 'connect-wait', 'connect', 'open-pr', 'review-spawn', 'review', 'reread', 'corrections', 'open-point', 'upstream', 'order', 'order-replace', 'ci', 'ci-red'] as const;
export type TurnState = (typeof TURN_STATES)[number];
export type ActorKind = 'implementer' | 'reviewer' | 'loop' | 'ci' | 'upstream' | 'open-point';
/** agent = ask → replace → park; loop = the loop's own step: straight to the park; ci (#823) = a CI that moves is never silent and a frozen one NEVER parks: re-deliver (#775) + ONE human escalation; delegate = the move is another ticket's (its clock runs, the park of that ticket parks this one). */
export type Rungs = 'agent' | 'loop' | 'delegate' | 'ci';
export interface StateRule { actor: ActorKind; /** × `watchMs` */ weight: number; rungs: Rungs; /** what the actor owes — the ask and the park say it */ owes: string }

/** Weights from the typed journals of series 15 (v407–v410, 8 runs): reviewer record p50 2–4 min / p90 11 / max 21; correction → new head p50 5 / p90 10; code → nomination p50 12 / p90 32 / max 40; CONNECT → follows p50 20 / p90 29 (a rebuild + tests); approved → merge p50 7 / p90 18 / max 21. */
export const STATE_RULES: Record<TurnState, StateRule> = {
  start: { actor: 'loop', weight: 1.5, rungs: 'loop', owes: 'start an implementer on the ticket' },
  implementing: { actor: 'implementer', weight: 1.5, rungs: 'agent', owes: 'push its code and nominate the head (`fanout nominate`)' },
  'nominated-read': { actor: 'loop', weight: 1, rungs: 'loop', owes: 'read the head the implementer nominated' },
  nomination: { actor: 'implementer', weight: 1, rungs: 'agent', owes: 'nominate its head (`fanout nominate`)' },
  'connect-wait': { actor: 'upstream', weight: 1, rungs: 'delegate', owes: 'get its upstream reviewed (the CONNECT is due once it is approved)' },
  connect: { actor: 'implementer', weight: 1.5, rungs: 'agent', owes: 'connect to its approved upstream (merge commit, rebuild, push, `fanout status connected`)' },
  'open-pr': { actor: 'loop', weight: 1, rungs: 'loop', owes: 'open the pull request' },
  'review-spawn': { actor: 'loop', weight: 1.5, rungs: 'loop', owes: 'spawn the reviewer on the head' },
  review: { actor: 'reviewer', weight: 1, rungs: 'agent', owes: 'record its review of the head (`fanout record`)' },
  reread: { actor: 'reviewer', weight: 1, rungs: 'agent', owes: 'record a NEW verdict on the unchanged head' },
  corrections: { actor: 'implementer', weight: 1, rungs: 'agent', owes: 'push the corrections of its reviewer (a new head) or say they are fixed' },
  'open-point': { actor: 'open-point', weight: 1, rungs: 'delegate', owes: 'settle the open point (its own orders and the loop\'s fixed rule, #676)' },
  upstream: { actor: 'upstream', weight: 1, rungs: 'delegate', owes: 'merge the upstream ticket' },
  order: { actor: 'implementer', weight: 1, rungs: 'agent', owes: 'push the head the loop\'s SYNC / FIX order asks for' },
  'order-replace': { actor: 'loop', weight: 1.5, rungs: 'loop', owes: 'start a fresh implementer on the same branch' },
  ci: { actor: 'ci', weight: 3, rungs: 'ci', owes: 'finish its checks green on the head (a full run is the heavy step)' },
  'ci-red': { actor: 'implementer', weight: 1.5, rungs: 'agent', owes: 'fix the red check(s) on its head and push (the CI step sent it the failing log)' },
};
/** Which turn states a non-terminal ticket status can be in: a status added to `TICKET_STATUSES` without an entry here does not compile — the machine and its table cannot drift apart. */
export const STATUS_TURN_STATES: Record<Exclude<TicketStatus, 'merged' | 'dropped' | 'parked'>, readonly TurnState[]> = {
  todo: ['start'],
  started: ['start', 'implementing', 'nominated-read', 'nomination', 'connect-wait', 'connect', 'order-replace'],
  nominated: ['open-pr', 'review-spawn', 'review', 'reread', 'corrections', 'open-point', 'upstream', 'order', 'ci', 'ci-red'],
  gated: ['open-pr', 'review-spawn', 'review', 'reread', 'corrections', 'open-point', 'upstream', 'order', 'ci', 'ci-red'],
};

export const DEFAULT_WATCH_MS = 20 * 60_000;
/** The deadline of one state, in ms: the config's override (minutes), else the state's weight × the base. */
export const deadlineMsOf = (state: TurnState, o: { watchMs?: number; deadlinesMin?: Partial<Record<TurnState, number>> }): number => {
  const over = o.deadlinesMin?.[state];
  return over !== undefined ? over * 60_000 : Math.round(STATE_RULES[state].weight * (o.watchMs ?? DEFAULT_WATCH_MS));
};
/** `ci=90,connect=45` → the per-state overrides (minutes); throws on an unknown state / a non-number. */
export function parseDeadlines(spec: string): Partial<Record<TurnState, number>> {
  const out: Partial<Record<TurnState, number>> = {};
  for (const part of spec.split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^([a-z-]+)=(\d+)$/.exec(part);
    if (!m || !(TURN_STATES as readonly string[]).includes(m[1]) || Number(m[2]) <= 0) throw new Error(`--deadline wants <state>=<minutes> (states: ${TURN_STATES.join(', ')}); got ${JSON.stringify(part)}`);
    out[m[1] as TurnState] = Number(m[2]);
  }
  return out;
}

/** The next rung owed by an actor that has been silent for `quietMs`: pure. rung = rungs already climbed in this state. */
export type Rung = 'ask' | 'replace' | 'park' | 'redeliver' | 'escalate';
/** #823 — the rungs of a frozen CI: `redeliver` while the forge can and the head has tries left (the human is told with the FIRST), then `escalate` once if no re-delivery could tell them; NEVER `park`. */
export function nextRung(i: { rungs: Rungs; rung: number; quietMs: number; deadlineMs: number; canReplace: boolean; replacementsLeft: boolean; ci?: { tries: number; canRedeliver: boolean; escalated: boolean } }): Rung | null {
  if (i.rungs === 'delegate' || i.quietMs < i.deadlineMs) return null;
  if (i.rungs === 'ci') { const c = i.ci ?? { tries: 0, canRedeliver: false, escalated: false }; return c.canRedeliver && c.tries < CI_REDELIVER_MAX ? 'redeliver' : c.escalated ? null : 'escalate'; }
  if (i.rungs === 'loop') return 'park';
  if (i.rung === 0) return 'ask';
  if (i.rung === 1) return i.canReplace && i.replacementsLeft ? 'replace' : 'park';
  return 'park';
}

/** What a ticket's state looks like to the clock: anything an agent or the loop CHANGED about it. The ladder's own messages are not in it. */
export function fingerprint(s: LoopState, id: string, state: TurnState): string {
  const t = s.tickets[id];
  const o = s.loop.orders[id];
  return JSON.stringify([state, t.status, t.head, t.pr, t.implementer, t.review?.reviewer?.id ?? null, (t.reviews ?? []).length, t.review?.briefs?.length ?? 0, (t.rounds ?? []).length,
    countsThrough(t, (t.reviews ?? []).length).open.length, Object.values(t.findings).filter((f) => f.settled || f.decision).length, o ? [o.head, o.n, !!o.replacing] : null, s.loop.nominated?.[id]?.head ?? null, s.loop.openRefused?.[id]?.head ?? null, Object.keys(s.loop.asked[id] ?? {}).length, Object.keys(t.builtOn).length]);
}

/** A sign of life that is not an agent's running turn (a bus message, a CI check that moved): the key says WHAT, so the same sign is not counted twice. */
export function noteLife(ctx: LoopCtx, id: string, key: string): void {
  if (ctx.st().loop.life?.[id]?.key === key) return;
  const at = ctx.deps.now();
  ctx.update((x) => withLoop(x, { ...x.loop, life: { ...x.loop.life, [id]: { key, at } } }));
}

const mins = (ms: number): number => Math.round(ms / 60_000);
const actorOf = (s: LoopState, id: string, kind: ActorKind): string | null => (kind === 'implementer' ? s.tickets[id].implementer ?? null : kind === 'reviewer' ? s.tickets[id].review?.reviewer?.id ?? null : null);
/** The actor's last statement, for the park: the implementer's last status, else the last verdict recorded on the ticket. */
function lastStatement(s: LoopState, id: string): string {
  const said = s.loop.said?.[id];
  if (said?.body) return `implementer said « ${said.body} »`; // already clipped (and marked « … ») where the loop stored it
  const t = s.tickets[id];
  const last = (t.reviews ?? [])[(t.reviews ?? []).length - 1];
  return last ? `last review ${last.n} of ${head12(last.head)}: ${last.verdict}` : 'nothing said';
}
export const renderAsk = (i: { ticket: string; state: TurnState; owes: string; quietMin: number }): string => [
  `WHERE ARE YOU — the loop has seen nothing from you on ${i.ticket} for ${i.quietMin} min. The state is « ${i.state} » and the next move is yours: ${i.owes}.`,
  `Do it in this turn, or say exactly where you stand (\`orchestra fanout status ${i.ticket} <code>\`: what you did, what blocks you). A message is not the move.`,
].join('\n');

export interface LadderHarness {
  /** `turnClassify` of fanout-loop.ts: the state and the turn's words */
  classify: (s: LoopState, id: string) => { state: TurnState; turn: string };
  /** end the ticket's implementer on purpose (`releaseImplementer`) */
  release: (ctx: LoopCtx, id: string) => Promise<void>;
}

const isOpen = (s: LoopState, id: string): boolean => { const t = s.tickets[id]; return !!t && t.status !== 'merged' && t.status !== 'dropped' && t.status !== 'parked'; };

/** The host's Pause froze every member: no clock runs while it lasts (called by the loop on every paused pass). */
export function holdClocks(ctx: LoopCtx): void {
  const w = readLoopState(ctx.deps.home, ctx.deps.run)?.loop.ladder; // no state yet (the plan step has not run): nothing to hold
  if (!w || !Object.keys(w).length) return;
  const now = ctx.deps.now();
  ctx.update((x) => withLoop(x, { ...x.loop, ladder: Object.fromEntries(Object.entries(x.loop.ladder ?? {}).map(([id, e]) => [id, { ...e, lifeAt: now }])) }));
}

/** #823 — the CI of a head as the ladder reads it: its signature moves when a job registers, starts or finishes (a re-run, a re-delivery); `red` = the checks red now. Written to `loop.ciRead`; a NEW signature is a sign of life of the CI (`noteLife`). */
export const ciSigOf = (checks: Array<{ name: string; status: string; jobId?: string }>): string => checks.map((c) => `${c.name}=${c.status}:${c.jobId ?? ''}`).sort().join(',');
async function readCiLife(ctx: LoopCtx, id: string, pr: number, head: string): Promise<void> {
  let checks: Awaited<ReturnType<LoopCtx['deps']['forge']['checks']>>;
  try { checks = await portsOf(ctx.deps, ctx.st(), id).forge.checks(pr, head); } catch { return; } // an unreadable forge is no sign either way (the outage rules own it)
  const sig = ciSigOf(checks);
  const required = await requiredFor(ctx.deps, ctx.st(), id, checks);
  const reds = checks.filter((c) => c.status === 'red');
  const cut = cutKinds(reds, required);
  const red = reds.filter((c) => !cut.has(c)).map((c) => c.name).sort(); // a check cut by time (and the aggregate red because of it) is not the implementer's turn (fanout-ci-cut.ts)
  const cur = ctx.st().loop.ciRead?.[id];
  if (!cur || cur.head !== head || cur.sig !== sig) ctx.update((x) => withLoop(x, { ...x.loop, ciRead: { ...x.loop.ciRead, [id]: { head, sig, red, at: ctx.deps.now() } } }));
  if (checks.length > 0) noteLife(ctx, id, `ci:${head}:${sig}`);
}
/** the frozen-CI counters of the ticket's CURRENT head (a new head starts again); #775's own re-deliveries of the head count too: at most `CI_REDELIVER_MAX` per head between the two. */
function ciRungsOf(s: LoopState, id: string): { tries: number; canRedeliver: boolean; escalated: boolean } {
  const head = s.tickets[id]?.head;
  const f = s.loop.ciFrozen?.[id];
  const m = s.loop.ciMissing?.[id];
  const mine = f && f.head === head ? f : null;
  return { tries: Math.max(mine?.n ?? 0, m && m.head === head ? m.attempts : 0), canRedeliver: !!s.tickets[id]?.pr, escalated: !!mine?.escalated };
}
/** #823 — a CI with no job registered, started or finished for the deadline: the loop re-delivers the head without a new sha (#775: close + reopen, never an empty commit) and tells a person ONCE; it never parks the ticket. */
async function frozenCi(ctx: LoopCtx, id: string, rung: 'redeliver' | 'escalate', ids: { reason: string } & Record<string, unknown>, quietMin: number, climbed: () => void): Promise<void> {
  const { deps } = ctx;
  const s = ctx.st();
  const t = s.tickets[id];
  const head = t.head!;
  const cur = s.loop.ciFrozen?.[id]?.head === head ? s.loop.ciFrozen![id] : { head, n: 0 };
  const put = (v: typeof cur & { escalated?: true; lastAt?: string }): void => { ctx.update((x) => withLoop(x, { ...x.loop, ciFrozen: { ...x.loop.ciFrozen, [id]: v } })); };
  let via: string | null = null, failed: string | null = null;
  if (rung === 'redeliver') {
    const { forge } = portsOf(deps, s, id);
    if (!forge.redeliver || !t.pr) failed = 'this forge cannot re-deliver';
    else {
      put({ ...cur, n: cur.n + 1, lastAt: deps.now() }); // recorded BEFORE the call: a crash never re-delivers twice in a window
      try { via = (await forge.redeliver(t.pr!, head)).via; } catch (e) { failed = e instanceof Error ? e.message : String(e); }
    }
    if (via) ctx.did(`${id}: CI on PR #${t.pr} head ${head12(head)} FROZE (no job started or finished for ${quietMin} min) — re-delivered by ${via} (attempt ${cur.n + 1}), no new sha`, { kind: 'ladder', act: 'redeliver', ...ids, via, n: cur.n + 1, pr: t.pr, head: head12(head) });
    else ctx.did(`${id}: CI on PR #${t.pr} head ${head12(head)} FROZE (${quietMin} min) — re-delivery failed (${failed}); next try after another deadline`, { kind: 'ladder', act: 'redeliver-failed', ...ids, n: cur.n + 1, pr: t.pr, head: head12(head), error: failed });
  }
  const again = ctx.st().loop.ciFrozen?.[id] ?? cur;
  if (!again.escalated) { // ONE human escalation per frozen head: said in the log and as a typed event; the ticket stays where it is
    put({ ...again, escalated: true });
    ctx.did(`${id}: NEEDS A PERSON — the CI of PR #${t.pr} head ${head12(head)} is frozen (${quietMin} min with no job started or finished)${via ? ', re-delivered once' : ''}; the ticket is NOT parked`, { kind: 'ladder', act: 'escalate', ...ids, pr: t.pr, head: head12(head), what: 'frozen CI' });
    ctx.event({ kind: 'escalate', role: 'ci', ticket: id, reason: 'ci-frozen', to: 'person', what: `CI frozen ${quietMin} min on ${head12(head)}`, head: head12(head), waitedMin: quietMin });
  }
  climbed();
}

/** The clock of every open ticket, one ladder for every state. */
export async function stepLadder(ctx: LoopCtx, h: LadderHarness): Promise<void> {
  const { deps } = ctx;
  const watchMs = deps.options.watchMs ?? DEFAULT_WATCH_MS;
  if (watchMs <= 0) return;
  if (ctx.st().loop.external) { holdClocks(ctx); return; } // #775: a declared forge outage is an external pause — no deadline runs inside it
  const was = ctx.step;
  ctx.step = 'ladder';
  for (const id of (ctx.st().plan?.tickets ?? []).filter((x) => isOpen(ctx.st(), x))) await ctx.guard(`${id} ladder`, async () => {
    if (!isOpen(ctx.st(), id)) return;
    const now = deps.now();
    const t0 = ctx.st().tickets[id];
    if (t0.pr && t0.head) { const c0 = h.classify(ctx.st(), id); if (c0.state === 'ci' || c0.state === 'ci-red') await readCiLife(ctx, id, t0.pr, t0.head); } // #823: the CI's own moves are its sign of life, read here whatever the delivery step decided
    const s = ctx.st();
    const t = s.tickets[id];
    const cls = h.classify(s, id);
    const rule = STATE_RULES[cls.state];
    const fp = fingerprint(s, id, cls.state);
    const w = s.loop.ladder?.[id];
    if (!w || w.fp !== fp) { ctx.update((x) => withLoop(x, { ...x.loop, ladder: { ...x.loop.ladder, [id]: { fp, state: cls.state, since: now, rung: 0 } } })); return; }
    const ws = actorOf(s, id, rule.actor);
    const live = ws ? deps.fleet.live(ws) : true;
    const alive = id in s.loop.held || (!!ws && live && (idleNow(ctx, ws) === null || (busWakePending(ctx, ws) && receiptOf(ctx, ws) !== 'unread'))); // #782: an order the member has not acked is no life (its ack is, `receiptOf` → `noteLife`); an Admission hold, a running / queued turn or a test process: the actor is at work
    const waitsCi = rule.actor === 'reviewer' && !!t.head && ciAwaited(s, id, t.head); // #1153: a reviewer told to wait for the loop's CI reading is not silent
    if (alive || waitsCi) { if (w.lifeAt !== now) ctx.update((x) => withLoop(x, { ...x.loop, ladder: { ...x.loop.ladder, [id]: { ...x.loop.ladder![id], lifeAt: now } } })); return; }
    if (ws && !live) return; // a dead actor is the loop's own replacement path (counted, bounded by `maxReplacements`)
    const quietFrom = Math.max(...[w.since, w.lifeAt, w.rungAt, ctx.st().loop.life?.[id]?.at].filter((x): x is string => !!x).map((x) => Date.parse(x)));
    const quiet = Date.parse(now) - quietFrom;
    const deadline = deadlineMsOf(cls.state, deps.options);
    const replaced = s.loop.replaced[`ladder:${id}`] ?? 0;
    const rung = nextRung({ rungs: rule.rungs, rung: w.rung, quietMs: quiet, deadlineMs: deadline, canReplace: rule.actor === 'implementer' || (rule.actor === 'reviewer' && !!deps.fleet.replaceReviewer), replacementsLeft: replaced < (deps.options.maxReplacements ?? 2), ci: ciRungsOf(s, id) });
    if (!rung) return;
    const waited = Date.parse(now) - Date.parse(w.since);
    const actor = ws ?? rule.actor;
    const ids = { ticket: id, role: rule.actor, actor, state: cls.state, reason: 'silence', deadlineMin: mins(deadline), waitedMin: mins(waited), quietMin: mins(quiet), rung: w.rung + 1 };
    const climbed = (): void => { ctx.update((x) => withLoop(x, { ...x.loop, ladder: { ...x.loop.ladder, [id]: { ...x.loop.ladder![id], rung: w.rung + 1, rungAt: now } } })); };
    if (rung === 'redeliver' || rung === 'escalate') { await frozenCi(ctx, id, rung, ids, mins(quiet), climbed); return; }
    if (rung === 'ask' && ws) {
      const b = rule.actor === 'implementer' && cls.state === 'corrections' ? batchTextOf(s, id) : null; // « re-dispatch what the state names »: the batch of corrections; a state with its own order ladder (nomination, CONNECT, SYNC, review record) asks only
      const reminder = cls.state === 'implementing' ? `REMINDER — the next move is yours: ${rule.owes}. Push your branch and run \`orchestra fanout nominate ${id}\` / \`orchestra fanout status ${id} <code>\`.` : '';
      const text = withPreface(renderAsk({ ticket: id, state: cls.state, owes: rule.owes, quietMin: mins(quiet) }), b?.text ?? reminder);
      await deps.fleet.wake(ws, text);
      ctx.did(`${id}: silent ${mins(quiet)} min in « ${cls.state} » — ${rule.actor} ${ws} asked where it is${b ? ` and sent the corrections batch of round ${b.round} again` : reminder ? ' and reminded of what it owes' : ''}`, { kind: 'ladder', act: 'ask', ...ids, what: cls.turn.slice(0, 120), redispatched: !!(b || reminder) });
      if (b) ctx.event({ kind: 'order', order: 'corrections', ticket: id, reason: 'no-state-change', actor: ws, round: b.round, findings: b.findings, head: head12(b.head), resend: true });
      else if (reminder) ctx.event({ kind: 'order', order: 'reminder', ticket: id, actor: ws, reason: 'no-state-change', what: cls.turn.slice(0, 120) });
      ctx.event({ kind: 'escalate', role: rule.actor, ticket: id, actor: ws, reason: 'no-state-change', what: cls.turn.slice(0, 120), to: b || reminder ? 'redispatch' : 'ask', waitedMin: mins(waited), state: cls.state });
      climbed();
      return;
    }
    if (rung === 'replace' && ws) {
      if (rule.actor === 'implementer') await h.release(ctx, id); else await deps.fleet.replaceReviewer?.(id);
      ctx.update((x) => ({ ...x, loop: { ...x.loop, replaced: { ...x.loop.replaced, [`ladder:${id}`]: replaced + 1 } } }));
      ctx.did(`${id}: still silent ${mins(quiet)} min in « ${cls.state} » — ${rule.actor} ${ws} replaced`, { kind: 'ladder', act: 'replace', ...ids, what: rule.owes.slice(0, 120) });
      ctx.event({ kind: 'replace', role: rule.actor === 'reviewer' ? 'reviewer' : 'implementer', ticket: id, actor: ws, reason: 'deadline', because: 'silent', state: cls.state, head: head12(t.head) });
      climbed();
      return;
    }
    const why = `silent ${mins(quiet)} min in state « ${cls.state} »: ${rule.actor === 'loop' || rule.actor === 'ci' ? rule.actor : `${rule.actor} ${ws ?? ''}`.trim()} owes it — ${rule.owes}; last statement: ${lastStatement(s, id)}`;
    ctx.update((x) => (x.tickets[id].status === 'parked' ? x : parkTicket(x, id, { cause: 'situation', reason: why }, now)));
    ctx.did(`parked ${id}: ${why}`, { kind: 'ladder', act: 'park', ...ids, what: rule.owes.slice(0, 120) });
    ctx.event({ kind: 'park', ticket: id, reason: 'deadline', cause: 'situation', actor: 'a person', state: cls.state, owedBy: ws ?? rule.actor });
  });
  ctx.step = was;
}
