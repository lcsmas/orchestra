// #606 (spec #601 stories 12–15, decisions 6–7) — `stepCorrections` of the Boucle (`orchestra fanout run`): findings to the SAME author in ONE batch, the SAME reviewer on the new head,
// a fresh author only when the author is dead, and the situation (open findings + candidate tree) seen twice parks the ticket. No counters, nothing in memory between passes: the state file is the memory.
// Built on the FROZEN NAMES v1 of ledger #613 (LoopDeps / FleetPort / GitPort, #603's rounds + parkTicket): the narrow `CorrectionsDeps` below is a structural SUBSET of LoopDeps, so the real LoopCtx assigns to it.
import { ciPreHeld } from './fanout-loop-ci-preread.ts';
import { readLoopSide } from './fanout-loop-side.ts';
import { countsThrough } from './fanout-record.ts';
import { LoopKilled } from './fanout-loop-kill.ts';
import { renderRunChoices } from './fanout-brief-common.ts';
import { disagreementReason, standingFindings, STATEMENT_MAX } from './fanout-loop-disagree.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { contractPointRefusal, heldContracts, openContractPoint } from './fanout-contract-point.ts';
import { contractFindingId, contractVersion } from './fanout-contracts.ts';
import { cascadeEvents } from './fanout-cascade-events.ts';
import type { EventInput } from './fanout-loop-events.ts';
import {
  applyTicketPatch, blockingMinors, parkTicket, readState, recordRound, sameContent, situationFingerprint, stateFile, switchesOf, updateState,
  type FanoutState, type FindingRecord, type ReviewEntry, type TicketState,
} from './fanout-state.ts';


/** The subset of LoopDeps (ledger #613 FROZEN NAMES v1) this step reads; `home`/`run` locate the state file. */
export interface CorrectionsDeps {
  home: string;
  run: string;
  now(): string;
  /** the prose line AND its typed event, in the same call (fanout-loop-events.ts) */
  log(line: string, ev: EventInput): void;
  fleet: {
    live(ws: string): boolean;
    wake(ws: string, text: string): Promise<unknown>;
    /** the shipped `startRun`: respawns the implementer of a ticket that has none LIVE (never a second one for a live one). */
    start(): Promise<unknown>;
    /** the shipped `review` verb's host op: wakes the SAME live reviewer on a new head, replaces it only when dead, noop when already briefed on the head. */
    spawnReviewer(ticket: string, head: string): Promise<{ id: string }>;
  };
  git: { head(branch: string): Promise<string | null>; tree(sha: string): Promise<string | null> };
}
/** Where the state lives: the file under `home` by default; a test hands an in-memory one. */
export interface CorrectionsStore { read(): FanoutState | null; update(fn: (s: FanoutState) => FanoutState): FanoutState }
/** `ctx.guard` of the loop: one ticket's share of the step — a thrown PORT error is logged and retried next pass; a refusal or a kill still ends the pass. Absent = unguarded (the unit tests). */
export interface CorrectionsCtx { deps: CorrectionsDeps; store?: CorrectionsStore; guard?: (label: string, fn: () => Promise<void>) => Promise<boolean> }

export type CorrectionsOutcome =
  | { ticket: string; action: 'sent'; to: string; round: number; findings: string[]; noted: string[]; replaced: boolean }
  | { ticket: string; action: 'parked'; why: 'same-situation' | 'same-tree' | 'disagreement'; findings: string[] }
  | { ticket: string; action: 'contract-point'; contract: string; point: number; findings: string[] }
  | { ticket: string; action: 'reviewer-woken'; head: string; reviewer: string }
  | { ticket: string; action: 'reviewer-changed'; expected: string; got: string }
  | { ticket: string; action: 'blocked'; why: string };

const short = (s: string): string => s.slice(0, 12);
const clipSaid = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, STATEMENT_MAX);
const isDone = (t: TicketState): boolean => t.status === 'merged' || t.status === 'dropped' || t.status === 'parked' || !!t.parked;

export function diskStore(deps: Pick<CorrectionsDeps, 'home' | 'run'> & Partial<Pick<CorrectionsDeps, 'log'>>): CorrectionsStore {
  const file = stateFile(deps.home, deps.run);
  return {
    read: () => readState(file),
    update: (fn) => {
      let before: FanoutState | null = null;
      const after = updateState(file, (cur) => { if (!cur) throw new Error(`no state for run ${deps.run}`); before = cur; return fn(cur); });
      for (const ev of cascadeEvents(before, after, { releases: true })) deps.log?.(`corrections: ${ev.ticket} ${ev.kind === 'park' ? 'parked' : 'released'} — ${ev.reason} ${ev.upstream}`, ev); // the dependents a park moved (parkTicket)
      return after;
    },
  };
}

/** What the author must fix as of review `r`: the findings still open then, BLOCKING / MAJOR, plus the MINORs the run's `minorPolicy` blocks the merge on (`blockingMinors`: none under legacy / refuse). */
export function mustFixOf(state: FanoutState, ticket: string, r: Pick<ReviewEntry, 'n'>): { fix: string[]; noted: string[] } {
  const t = state.tickets[ticket];
  const open = countsThrough(t, r.n).open;
  const minors = new Set(blockingMinors(state, ticket));
  const fix = open.filter((id) => t.findings[id].severity !== 'MINOR' || minors.has(id));
  return { fix, noted: open.filter((id) => !fix.includes(id)) };
}
/** The reviews that sent the author back: `changes-requested` with something to fix. */
const changingReviews = (state: FanoutState, ticket: string): Array<{ r: ReviewEntry; fix: string[]; noted: string[] }> =>
  (state.tickets[ticket].reviews ?? []).filter((r) => r.verdict === 'changes-requested').map((r) => ({ r, ...mustFixOf(state, ticket, r) })).filter((x) => x.fix.length > 0);

const demoOf = (f: FindingRecord): string => (f.demonstration ? `\n   demonstrated — input: ${f.demonstration.input} | observed: ${f.demonstration.observed} | expected: ${f.demonstration.expected}` : '');
/** #751 — the corrections batch of the latest changes-requested review (the one the author owes), as it would be sent again; null = none is owed. */
export function batchTextOf(state: FanoutState, ticket: string): { text: string; round: number; findings: string[]; head: string } | null {
  const ch = changingReviews(state, ticket);
  const x = ch[ch.length - 1];
  if (!x) return null;
  const round = (state.tickets[ticket].rounds ?? []).length || 1;
  return { text: renderBatch(state, ticket, x, round, false), round, findings: x.fix, head: x.r.head };
}
/** ONE message for the whole round (never one per finding); a plain MINOR is not in it. */
export function renderBatch(state: FanoutState, ticket: string, c: { r: ReviewEntry; fix: string[] }, round: number, fresh: boolean): string {
  const t = state.tickets[ticket];
  const lines = c.fix.map((id, i) => { const f = t.findings[id]; return `${i + 1}. ${id} ${f.severity}${f.kind === 'process' ? ' (process: edit the PR body)' : ''} — ${f.text ?? '(the reviewer gave no text: read its review)'}${f.raisedOn ? ` [raised on ${short(f.raisedOn)}]` : ''}${demoOf(f)}`; });
  return [
    `Corrections for ${ticket}, round ${round} — the reviewer read ${short(c.r.head)} and asked for changes.`,
    ...(fresh ? ['You replace the previous author of this ticket: the branch already holds its work — read it before changing anything.'] : []),
    `Fix ALL ${c.fix.length} in ONE push to ${t.branch ?? 'your branch'}, then stop; your reviewer reads the fix. Do not message anyone and do not record a verdict.`,
    ...lines,
    ...(renderRunChoices(state) ? ['', '## Choices of the run', renderRunChoices(state)] : []),
    ...(c.fix.some((id) => t.findings[id].kind === 'process') ? [`For a "process" finding: edit the PR body, then push a commit (\`git commit --allow-empty\` if nothing else changes) and run ONE \`orchestra fanout status ${ticket} fixed "<new head sha>"\` saying it is done — a finding is only closed on a later head than the one it was raised on.`] : []),
  ].join('\n');
}

/** The pass: for every ticket in review that is not merged / dropped / parked — (1) a review that asked for changes and whose round is not recorded yet is a round: the same situation (or the same tree) seen before parks the ticket,
 *  else the batch goes to the live author (a dead one is replaced through `start`, which never doubles a live one) and the round is recorded AFTER the send (a crash resends, never loses); (2) a head (a new sha, even with the same tree) the reviewer has not read since the batch
 *  wakes the recorded reviewer (`spawnReviewer`: same one while live). */
export async function runCorrections(ctx: CorrectionsCtx): Promise<CorrectionsOutcome[]> {
  const { deps } = ctx;
  const store = ctx.store ?? diskStore(deps);
  const out: CorrectionsOutcome[] = [];
  const first = store.read();
  if (!first) return out;
  const ticketPass = async (id: string): Promise<void> => {
    const state = store.read()!;
    const t = state.tickets[id] as TicketState | undefined;
    if (!t || isDone(t) || !t.branch || !(t.reviews ?? []).length) return;
    const head = await deps.git.head(t.branch);
    if (!head) return;
    const tree = await deps.git.tree(head);
    const changing = changingReviews(state, id);
    const fpOf = (x: (typeof changing)[number]): string => situationFingerprint({ openFindings: x.fix, tree: x.r.tree ?? x.r.head });
    // the round of review n is recorded under n = the review's number (n shared with #607's CI rounds: asked in the report); read from the CURRENT state each time
    const done = (s: FanoutState, x: (typeof changing)[number]): boolean => (s.tickets[id].rounds ?? []).some((q) => q.n === x.r.n); // by number ONLY: a later settle / decision changes `fix`, never un-does a round
    let cur = state;
    let stop = false;
    for (const x of changing.filter((c) => !done(state, c))) {
      const fp = fpOf(x);
      const seenFp = cur.tickets[id].rounds?.some((q) => q.fingerprint === fp) ?? false;
      // a finding id is never reused (`finding-exists`), so an undo cycle shows up as the same CONTENT rejected again: the earlier changing review that read this tree
      // (an ADJACENT same-tree review is the author doing nothing: `seenFp` parks it when the findings are the same, a reviewer who changed its mind about unchanged content gets a round)
      const seenTree = !!x.r.tree && changing.some((o, i) => o.r.n < x.r.n && o.r.tree === x.r.tree && changing.slice(i + 1).some((m) => m.r.n < x.r.n && m.r.tree !== x.r.tree));
      const keep = (s: FanoutState): FanoutState => recordRound(s, id, fp, deps.now(), x.r.n).state; // n = the review's number (#603's recordRound takes it)
      if (seenFp || seenTree) {
        // #733: the SAME contract finding held on the same tree twice is a question about the contract's sentence, not a stuck author: a contract point asks the plan step (amend / confirm); the consumer waits on it. A contract that already had its point answered parks as before
        const held = heldContracts(cur, id, x.fix).find((c) => contractPointRefusal(cur, id, c) === null);
        if (held) {
          let n = 0;
          cur = store.update((s) => { const o = openContractPoint(keep(s), { ticket: id, contract: held, findings: [contractFindingId(held)], head: x.r.head, tree: x.r.tree ?? null, now: deps.now() }); n = o.point.id; return o.state; });
          deps.log(`corrections: ${id} — contract ${held.id} (version ${contractVersion(held)}) held on the same tree twice (${x.fix.join(', ')}): contract point ${n} opened, the plan step is asked — the ticket waits on it, it is not parked`, { kind: 'contract-point', ticket: id, reason: 'opened', contract: held.id, version: contractVersion(held), point: n, findings: x.fix, round: x.r.n, head: x.r.head.slice(0, 12) });
          out.push({ ticket: id, action: 'contract-point', contract: held.id, point: n, findings: x.fix });
          stop = true;
          break;
        }
        const why = seenFp ? 'same-situation' : 'same-tree';
        cur = store.update((s) => parkTicket(keep(s), id, { cause: 'situation', reason: `${why === 'same-situation' ? 'the same open findings on the same tree' : 'the same tree again'} (${x.fix.join(', ')} on ${short(x.r.tree ?? x.r.head)}) — seen twice` }, deps.now()));
        deps.log(`corrections: ${id} parked — ${why} (${x.fix.join(', ')})`, { kind: 'park', ticket: id, reason: why, cause: 'situation', actor: 'a person', findings: x.fix, round: x.r.n, head: x.r.head.slice(0, 12) });
        out.push({ ticket: id, action: 'parked', why, findings: x.fix });
        stop = true;
        break;
      }
      // #753 rule 3: a finding that stood open through DISAGREEMENT_ROUNDS reviews of the same content (no new head, never `fixed`) is a disagreement, not a stuck author: parked at once with the last two statements
      const standing = standingFindings(cur.tickets[id], x.r, x.fix);
      if (standing.ids.length) {
        const said = readLoopState(deps.home, deps.run)?.loop.said?.[id] ?? null, f = cur.tickets[id].findings[standing.ids[0]];
        const reason = disagreementReason({ ids: standing.ids, reviews: standing.reviews, where: short(x.r.tree ?? x.r.head), reviewerSaid: f?.text ?? '(the reviewer gave no text)', implementerSaid: said?.body ?? null });
        cur = store.update((s) => parkTicket(keep(s), id, { cause: 'situation', reason }, deps.now()));
        deps.log(`corrections: ${id} parked — disagreement (${standing.ids.join(', ')} open through reviews ${standing.reviews.join(', ')} of one head)`, { kind: 'park', ticket: id, reason: 'disagreement', cause: 'situation', actor: 'a person', findings: standing.ids, rounds: standing.reviews.length, round: x.r.n, head: x.r.head.slice(0, 12), reviewerSaid: clipSaid(f?.text ?? ''), implementerSaid: clipSaid(said?.body ?? '') });
        out.push({ ticket: id, action: 'parked', why: 'disagreement', findings: standing.ids });
        stop = true;
        break;
      }
      const onCurrent = sameContent(x.r.head, x.r.tree, head, tree);
      if (!onCurrent || x !== changing[changing.length - 1]) { cur = store.update(keep); continue; } // a round already overtaken by a newer head / review: recorded, nothing to send
      const a = await sendBatch(ctx, cur, id, x, (cur.tickets[id].rounds?.length ?? 0) + 1);
      if (a.kind === 'blocked') { out.push({ ticket: id, action: 'blocked', why: a.why }); stop = true; break; }
      cur = store.update(keep);
      out.push({ ticket: id, action: 'sent', to: a.to, round: a.round, findings: x.fix, noted: x.noted, replaced: a.replaced });
    }
    if (stop) return;
    // (1b) a batch that is out, whose round is recorded, with the head unchanged and the author DEAD (out of context / gone) — or live but STARTED AFTER the round (the loop's `start` step respawned
    // it: a fresh session has never read the batch; `startRun` overwrites `start.at` on a respawn): the fresh author gets the batch again, with the hand-over line, ONCE (the round's `at` moves to the re-send)
    const lastRev = (store.read()!.tickets[id].reviews ?? []).slice(-1)[0];
    const lastChanging = changing[changing.length - 1];
    if (lastChanging && lastRev && lastRev.n === lastChanging.r.n && done(store.read()!, lastChanging) && sameContent(lastChanging.r.head, lastChanging.r.tree, head, tree)) {
      const cur2 = store.read()!;
      const author = cur2.tickets[id].implementer;
      const rnd = (cur2.tickets[id].rounds ?? []).find((q) => q.n === lastChanging.r.n);
      const startAt = cur2.tickets[id].start?.at;
      const startedAfter = !!author && deps.fleet.live(author) && !!rnd && !!startAt && Date.parse(startAt) > Date.parse(rnd.at);
      if (!author || !deps.fleet.live(author) || startedAfter) {
        const a2 = await sendBatch(ctx, cur2, id, lastChanging, cur2.tickets[id].rounds?.length ?? 1, startedAfter);
        if (a2.kind === 'blocked') out.push({ ticket: id, action: 'blocked', why: a2.why });
        else {
          store.update((x) => ({ ...x, tickets: { ...x.tickets, [id]: { ...x.tickets[id], rounds: (x.tickets[id].rounds ?? []).map((q) => (q.n === lastChanging.r.n ? { ...q, at: deps.now() } : q)) } } }));
          out.push({ ticket: id, action: 'sent', to: a2.to, round: a2.round, findings: lastChanging.fix, noted: lastChanging.noted, replaced: a2.replaced });
        }
        return;
      }
    }
    // (2) the author pushed: the recorded reviewer reads the fix (host op: same live reviewer, a replacement only for a dead one, noop when already briefed on this head)
    const t2 = store.read()!.tickets[id] as TicketState;
    const last = changing[changing.length - 1];
    const reviewed = (h: string): boolean => (t2.reviews ?? []).some((r) => r.head.startsWith(h) || h.startsWith(r.head));
    const want = t2.review?.reviewer?.id ?? null;
    if (last && want && done(store.read()!, last) && !reviewed(head) && !ciPreHeld({ loop: readLoopSide(deps.home, deps.run) }, id, head)) { // #794: the CI of the head is not read yet: the reviewer is not woken to run tests itself
      const live = deps.fleet.live(want);
      const briefsBefore = t2.review?.briefs?.length ?? 0;
      const got = await deps.fleet.spawnReviewer(id, head); // a NEW sha (even with the same tree) is read: a finding raised on a head is only closed on a later one
      if ((store.read()?.tickets[id]?.review?.briefs?.length ?? 0) > briefsBefore && live) deps.log(`corrections: ${id} — reviewer ${got.id} briefed on ${short(head)} (a new head with a tree the reviewer already judged: stepReview skips it)`, { kind: 'review-brief', ticket: id, actor: got.id, reason: 'new-head-same-tree', head: head.slice(0, 12) }); // #733: the one brief of a same-tree head — journaled where it is made
      if (live && got.id !== want) { deps.log(`corrections: ${id} — a second reviewer ${got.id} for the live ${want}: its verdict is not the one that read the findings`, { kind: 'error', ticket: id, reason: 'second-reviewer-for-live-one', actor: got.id, expected: want, head: head.slice(0, 12) }); out.push({ ticket: id, action: 'reviewer-changed', expected: want, got: got.id }); return; }
      out.push({ ticket: id, action: 'reviewer-woken', head, reviewer: got.id });
    }
  };
  for (const id of Object.keys(first.tickets)) {
    if (ctx.guard) await ctx.guard(`${id} corrections`, () => ticketPass(id)); else await ticketPass(id);
  }
  return out;
}

async function sendBatch(ctx: CorrectionsCtx, state: FanoutState, id: string, x: { r: ReviewEntry; fix: string[]; noted: string[] }, round: number, fresh = false): Promise<{ kind: 'sent'; to: string; replaced: boolean; round: number } | { kind: 'blocked'; why: string }> {
  const { deps } = ctx;
  const store = ctx.store ?? diskStore(deps);
  let author = state.tickets[id].implementer;
  let replaced = fresh; // `fresh` = the live author is a respawn that never read the batch
  if (!author || !deps.fleet.live(author)) {
    // the shipped `startRun` skips every ticket that is not todo|started (ruling v1.3): a nominated|gated ticket whose author died goes back to `started` (implementer + branch kept), then start() replaces the author
    if (state.tickets[id].status === 'nominated' || state.tickets[id].status === 'gated') store.update((s) => applyTicketPatch(s, id, { status: 'started' }, deps.now()));
    await deps.fleet.start(); // only a ticket with NO live implementer is (re)started there
    const again = store.read()!.tickets[id].implementer;
    if (!again || !deps.fleet.live(again)) { deps.log(`corrections: ${id} — no live author yet (${author ?? 'none recorded'}); the batch waits for the next pass`, { kind: 'skip', ticket: id, reason: 'no-live-author', round, ...(author ? { actor: author } : {}) }); return { kind: 'blocked', why: 'no-live-author' }; }
    replaced = true; // the previous author was NOT live: whoever is live now is a fresh session, even under the same workspace id (the dummy reuses it)
    deps.log(`corrections: ${id} — author ${author ?? 'none recorded'} is not live: a fresh author ${again} was started on its branch`, { kind: 'replace', role: 'implementer', ticket: id, actor: again, reason: 'died', via: 'corrections', ...(author ? { was: author } : {}) });
    author = again;
  }
  const text = renderBatch(store.read()!, id, x, round, replaced);
  try { await deps.fleet.wake(author, text); } catch (e) { if (e instanceof LoopKilled) throw e; deps.log(`corrections: ${id} — wake of ${author} failed (${(e as Error).message}); retried on the next pass`, { kind: 'error', ticket: id, reason: 'corrections-wake-failed', actor: author, round, error: (e as Error).message }); return { kind: 'blocked', why: 'wake-failed' }; }
  deps.log(`corrections: ${id} — one batch of ${x.fix.length} to ${author}${x.noted.length ? `; noted, not sent: ${x.noted.join(', ')}` : ''}`, { kind: 'order', order: 'corrections', ticket: id, reason: 'changes-requested', actor: author, round, findings: x.fix, noted: x.noted, head: x.r.head.slice(0, 12), fresh: replaced });
  return { kind: 'sent', to: author, replaced, round };
}

/** The named step of `LOOP_STEPS` (ledger #613 FROZEN NAMES v1): `stepCorrections(ctx)`. */
export async function stepCorrections(ctx: CorrectionsCtx): Promise<void> { await runCorrections(ctx); }
