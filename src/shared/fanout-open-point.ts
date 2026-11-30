// #676 — an OPEN POINT is run state: `orchestra fanout open-point <ticket> --about <other> --text "<t>"` writes `openPoints[]` instead of a prose line nobody reads. It blocks BOTH tickets
// (`gate`, `deliver`, the loop's approvals: `[open-point-unsettled]`) until it settles — a new head of the `about` ticket that ITS reviewer approves with the point listed as `addressed`, or a recorded
// decision (the loop's fixed rule, or the coordinator's). When `about` is already merged the loop opens a follow-up ticket (`followUpOf` set) that carries it. Pure; the verb is src/cli/fanout-open-point.ts.
import { effectiveSpec, OPEN_POINTS_MAX, OPEN_POINT_TEXT_MAX, SeatRefusal, applyTicketPatchCore, sameContent, seatRecordsOn, setPlan, type FanoutState, type FollowUpRefusal, type OpenPoint, type TicketState } from './fanout-state.ts';

const OP_CTRL = /[\x00-\x08\x0b-\x1f\x7f]/;
const openPointRefuse = (name: string, msg: string): never => { throw new SeatRefusal(name, msg); };

/** The fixed rule the loop applies to a point nobody addressed (decision 5: the reversible option; the loop never waits for a person). */
export const OPEN_POINT_FIXED_RULE = 'fixed rule of the loop (reversible option): the ticket the point is about stays as recorded';

export const openPointsOf = (state: FanoutState): OpenPoint[] => state.openPoints ?? [];
export const openPointsOpen = (state: FanoutState): OpenPoint[] => openPointsOf(state).filter((p) => p.status === 'open');
/** Does open point `p` hold ticket `id`? A #733 contract point holds the consumer (`from`) — never the owner it is about — and, once amended, the parties that must answer the new version again (`reanswer`); every other point holds `from`, the ticket it is about and the follow-up carrying it. */
export const holdsTicket = (p: OpenPoint, id: string): boolean => (p.contract ? p.from === id || (p.contract.phase === 'amended' && !!p.contract.reanswer?.includes(id)) : p.from === id || p.about === id || p.followUp === id);
/** The ids a follow-up chain covers: the ticket itself, the ticket it follows up, and so on (a follow-up of a follow-up). */
export function followChain(state: FanoutState, id: string): string[] {
  const out = [id];
  for (let up = state.tickets[id]?.followUpOf ?? null; up && !out.includes(up) && out.length < 9; up = state.tickets[up]?.followUpOf ?? null) out.push(up);
  return out;
}
/** The follow-up ticket id the loop gives point `n`: `<about>-op<n>`. */
export const followUpIdOf = (p: Pick<OpenPoint, 'about' | 'id'>): string => `${p.about.slice(0, 50)}-op${p.id}`;
/** `op-<n>` in a follow-up's `fixes`: the open point it carries (the loop writes it). */
export const openPointRef = (n: number): string => `op-${n}`;
export const parseOpenPointRef = (s: string): number | null => { const m = /^op-([1-9][0-9]*)$/.exec(s); return m ? Number(m[1]) : null; };

// #712 — a point that cannot NAME a problem holds two tickets for nothing (host 2, 9b: the text `x` held an approve 70 min). Frozen name `point-text-empty`.
export const POINT_MIN_WORDS = 6;
export const POINT_ANCHORLESS_WORDS = 15;
const PATH_RE = /[\w.@-]+\/[\w./@-]+|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|sh|py|css|sql|ya?ml|html)\b/;
const CRITERION_RE = /\bcriteri(?:on|a)\s*#?\d+|\bcrit[èe]re\s*#?\d+|[\w.-]+#\d+\b/i;
const QUOTE_RE = /"([^"]+)"|“([^”]+)”|«\s*([^»]+?)\s*»|`([^`]+)`/g;
const squash = (x: string): string => x.replace(/\s+/g, ' ').trim().toLowerCase();
/** Why `text` (about ticket `about`) cannot name a problem; null = it can. Fewer than 6 words: never. Fewer than 15 words: it must also name a file path, a contract id of the run, a criterion number, or quote a sentence (3+ words) of the target ticket's text. */
export function pointTextGap(state: FanoutState, about: string, text: string): string | null {
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words < POINT_MIN_WORDS) return `${words} word(s): a point says what the other ticket must do, in at least ${POINT_MIN_WORDS} words`;
  if (words >= POINT_ANCHORLESS_WORDS) return null;
  if (PATH_RE.test(text) || CRITERION_RE.test(text)) return null;
  if ((state.contracts ?? []).some((c) => text.split(/[^\w.#:-]+/).includes(c.id))) return null;
  const target = about in state.tickets ? squash(effectiveSpec(state, state.tickets[about]).specText ?? '') : '';
  for (const m of text.matchAll(QUOTE_RE)) {
    const q = squash(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
    if (q.split(' ').length >= 3 && (!target || target.includes(q))) return null;
  }
  return `${words} words and no file path, contract id, criterion number or quoted sentence of ${about}'s text: name the problem (under ${POINT_ANCHORLESS_WORDS} words it must point at something)`;
}

/** `fanout open-point <from> --about <about> --text <t>`. Under seatRecords=on only `from`'s own implementer or recorded reviewer, vouched by the host, raises it (an implementer / reviewer of ANOTHER ticket, the coordinator: `[open-point-caller]`). Same point twice = the same number (idempotent). */
export function recordOpenPoint(state: FanoutState, from: string, a: { about: string; text: string; callerId: string | null; callerVouched?: boolean; /** #744 — the head of `about` the raiser tested */ at?: string; now: string }): { state: FanoutState; point: OpenPoint; fresh: boolean } {
  const t = state.tickets[from];
  if (!t) return openPointRefuse('open-point-unknown-ticket', `${from} is not in the state of run ${state.run} (tickets: ${Object.keys(state.tickets).join(', ') || 'none'})`);
  const about = state.tickets[a.about];
  if (!about) return openPointRefuse('open-point-unknown-ticket', `--about ${a.about} is not in the state of run ${state.run} (tickets: ${Object.keys(state.tickets).join(', ') || 'none'})`);
  if (a.about === from) return openPointRefuse('open-point-self', `a point is about ANOTHER ticket (${from} is both): what your own ticket still needs, you do`);
  if (t.status === 'merged' || t.status === 'dropped') return openPointRefuse('open-point-closed', `${from} is ${t.status}: an open point is raised while the ticket is open`);
  if (about.status === 'dropped') return openPointRefuse('open-point-closed', `${a.about} is dropped: nothing can address a point about it`);
  const text = a.text.replace(/\r\n/g, '\n').trim();
  if (!text || text.length > OPEN_POINT_TEXT_MAX || OP_CTRL.test(text)) return openPointRefuse('open-point-bad', `the text must be the point in printable words (non-blank, at most ${OPEN_POINT_TEXT_MAX} characters)`);
  const gap = pointTextGap(state, a.about, text);
  if (gap) return openPointRefuse('point-text-empty', `the text cannot name a problem — ${gap}`);
  if (seatRecordsOn(state)) {
    if (a.callerVouched !== true) return openPointRefuse('open-point-caller', `the host could not vouch for ${a.callerId ?? 'this session'}: only ${from}'s implementer or reviewer, from its live session, raises an open point`);
    const mine = !!a.callerId && (t.implementer === a.callerId || t.review?.reviewer?.id === a.callerId);
    if (!mine) return openPointRefuse('open-point-caller', `only ${from}'s implementer (${t.implementer ?? 'none recorded'}) or recorded reviewer (${t.review?.reviewer?.id ?? 'none recorded'}) raises an open point on it; you are ${a.callerId ?? 'not identified'}`);
  }
  if (a.at !== undefined && !/^[0-9a-f]{7,64}$/.test(a.at)) return openPointRefuse('open-point-bad', `--at must be the head of ${a.about} you tested (7-40 lowercase hex), not ${JSON.stringify(a.at)}`);
  const stale = staleTestedHead(state, { from, about: a.about, ...(a.at ? { testedHead: a.at } : {}), status: 'open' });
  if (stale) return openPointRefuse('open-point-stale', `${a.about} has moved since the head you tested: you tested ${stale.tested.slice(0, 12)}, it is now ${stale.current.slice(0, 12)}${about.status === 'merged' ? ' (merged)' : ''} — re-verify on the current head; raise the point again only if it still fails there (\`--at ${stale.current.slice(0, 12)}\`)`);
  const list = openPointsOf(state);
  const same = list.find((p) => p.status === 'open' && p.from === from && p.about === a.about && p.text === text);
  if (same) return { state, point: same, fresh: false };
  if (list.length >= OPEN_POINTS_MAX) return openPointRefuse('open-point-bad', `the run already holds ${list.length} open points (at most ${OPEN_POINTS_MAX})`);
  const point: OpenPoint = { id: list.length + 1, from, about: a.about, text, at: a.now, status: 'open', aboutHead: about.head ?? null, aboutTree: about.tree ?? null, ...(a.at ? { testedHead: a.at } : {}) };
  return { state: { ...state, openPoints: [...list, point], updatedAt: a.now }, point, fresh: true };
}

// ── #691 — who an open point holds. The point lifts only when the reviewer of the ticket that carries it approves a NEW head, and that ticket cannot be reviewed before it is connected to its unmerged upstreams. So a point
// raised by A about a ticket that depends on A must NOT hold A (its merge, its CONNECTs): A would wait for B and B for A. Rule 1: `dependent`; rule 4: any other hold cycle found in the graph breaks the same way.
const isLive = (state: FanoutState, id: string): boolean => { const t = state.tickets[id]; return !!t && t.status !== 'merged' && t.status !== 'dropped'; };
/** Does `id` depend on `up`, directly or through other tickets (unmerged edges only: a merged ticket is no longer waited for)? */
export function dependsTransitively(state: FanoutState, id: string, up: string): boolean {
  const seen = new Set<string>();
  const walk = (x: string): boolean => {
    for (const d of state.tickets[x]?.dependsOn ?? []) {
      if (!isLive(state, d) || seen.has(d)) continue;
      if (d === up) return true;
      seen.add(d);
      if (walk(d)) return true;
    }
    return false;
  };
  return walk(id);
}
const liftTicketOf = (p: OpenPoint): string => p.followUp ?? p.about;
export interface PointRelease { id: number; kind: 'dependent' | 'cycle'; text: string }
/** The open points whose RAISER is not held (only the ticket that carries the point is): rule 1 = the point is about a ticket that depends on the raiser; rule 4 = the hold graph (X waits for its unmerged upstreams, and for the ticket that carries a point holding X) has a cycle through the raiser. */
export function pointReleases(full: FanoutState): Map<number, PointRelease> {
  const state: FanoutState = { ...full, openPoints: openPointsOf(full).filter((p) => !p.contract) }; // #733: a contract point holds its consumer only: it waits for no other ticket, so it is in no hold cycle
  const out = new Map<number, PointRelease>();
  const open = openPointsOpen(state);
  for (const p of open) {
    if (isLive(state, p.from) && isLive(state, liftTicketOf(p)) && dependsTransitively(state, liftTicketOf(p), p.from)) out.set(p.id, { id: p.id, kind: 'dependent', text: `deadlock: point ${p.id} (${p.from} → ${p.about}) — ${liftTicketOf(p)} depends on ${p.from} and cannot be reviewed before ${p.from} merges; ${p.from} is not held by it, only ${liftTicketOf(p)}` });
  }
  for (let round = 0; round <= open.length; round++) {
    const edges = new Map<string, Set<string>>();
    const add = (x: string, y: string): void => { if (x !== y && isLive(state, x) && isLive(state, y)) { if (!edges.has(x)) edges.set(x, new Set()); edges.get(x)!.add(y); } };
    for (const id of Object.keys(state.tickets)) for (const d of state.tickets[id].dependsOn) add(id, d);
    for (const p of open) { const l = liftTicketOf(p); for (const h of [p.about, p.followUp ?? p.about, ...(out.has(p.id) ? [] : [p.from])]) add(h, l); }
    const path = (from: string, to: string): string[] | null => { // BFS: the edges leading from `from` to `to`
      const prev = new Map<string, string>([[from, '']]);
      const q = [from];
      for (let i = 0; i < q.length; i++) for (const n of edges.get(q[i]) ?? []) if (!prev.has(n)) { prev.set(n, q[i]); if (n === to) { const r = [to]; for (let c = q[i]; c; c = prev.get(c)!) r.unshift(c); return r; } q.push(n); }
      return null;
    };
    let changed = false;
    for (const p of open) {
      if (out.has(p.id)) continue;
      const back = path(liftTicketOf(p), p.from);
      if (!back || !edges.get(p.from)?.has(liftTicketOf(p))) continue;
      out.set(p.id, { id: p.id, kind: 'cycle', text: `deadlock: point ${p.id} (${p.from} → ${p.about}) waits in a cycle ${[p.from, ...back].join(' → ')}; ${p.from} is not held by it, only ${liftTicketOf(p)}` });
      changed = true;
      break; // the graph changed: look again
    }
    if (!changed) break;
  }
  return out;
}
/** The unmerged direct upstreams of `about` that lead to `from` (or are it) and it has not connected to yet (`builtOn`): the order of a point raised by `from` waits for them (#691). */
export function unconnectedTowards(state: FanoutState, about: string, from: string): string[] {
  const t = state.tickets[about];
  if (!t) return [];
  return t.dependsOn.filter((d) => isLive(state, d) && (d === from || dependsTransitively(state, d, from)) && !t.builtOn?.[d]);
}
/** The hold lines of ticket `id` for the loop's log: each open point holding it (`point` = its id, for the journal), who can lift it. */
export function openPointHolds(state: FanoutState, id: string): Array<{ point: number; line: string }> {
  const rel = pointReleases(state);
  return openPointsOpen(state).filter((p) => (p.from === id && !rel.has(p.id)) || (p.contract ? holdsTicket(p, id) : (p.about === id || p.followUp === id))).map((p) => {
    if (p.contract) return { point: p.id, line: `${id}: approval held by contract point ${p.id} (${p.contract.contract}, ${p.contract.phase}): the plan step is asked about the sentence — lifted when it is answered and ${id}'s reviewer has read the new head (amended), or by the order to change the code (confirmed), or the loop's escalation` };
    const carrier = liftTicketOf(p);
    return { point: p.id, line: `${id}: approval held by open point ${p.id} (${p.from} → ${p.about}${p.followUp ? `, carried by ${p.followUp}` : ''}): “${p.text.replace(/\s+/g, ' ').slice(0, 100)}” — lifted by the reviewer of ${carrier} approving a NEW head with it addressed, a coordinator decision (fanout open-point --decide ${p.id}=<reason>), or the loop's fixed rule after its orders` };
  });
}
export const openPointHoldLines = (state: FanoutState, id: string): string[] => openPointHolds(state, id).map((h) => h.line);

/** The refusal of `gate` / `deliver` / the loop's approval for ticket `id`: an unsettled point it raised (unless #691 releases the raiser), is about, or carries (as a follow-up). A merged / dropped ticket is not judged (nothing left to deliver). null = free. */
export function openPointRefusal(state: FanoutState, id: string): FollowUpRefusal | null {
  const t = state.tickets[id];
  if (!t || t.status === 'merged' || t.status === 'dropped') return null;
  const rel = openPointsOpen(state).some((p) => p.from === id) ? pointReleases(state) : new Map<number, PointRelease>();
  const mine = openPointsOpen(state).filter((p) => (p.from === id && !rel.has(p.id)) || (p.contract ? holdsTicket(p, id) : (p.about === id || p.followUp === id)));
  if (!mine.length) return null;
  const line = (p: OpenPoint): string => p.contract ? `#${p.id} contract ${p.contract.contract} (${p.contract.phase}) of ${p.from}: the plan step is asked about its sentence` : `#${p.id} ${p.from} → ${p.about}${p.followUp ? ` (carried by ${p.followUp})` : ''}: “${p.text.replace(/\s+/g, ' ').slice(0, 120)}”`;
  return { reason: 'open-point-unsettled', detail: `${id}: ${mine.length} open point(s) block it — ${mine.map(line).join('; ')} — settled when the reviewer of ${[...new Set(mine.map((p) => p.followUp ?? p.about))].join(' / ')} approves a NEW head with the point listed in "addressed" (\`fanout record\`), or by a recorded decision (\`orchestra fanout open-point --decide <n>=<reason>\`, listed in the report)` };
}
export const openPointBlocked = (state: FanoutState, id: string): boolean => openPointRefusal(state, id) !== null;

/** The points `ticket`'s reviewer can address: open, about this ticket (or the ticket this follow-up follows). */
export function addressablePoints(state: FanoutState, ticket: string): OpenPoint[] {
  const chain = followChain(state, ticket);
  return openPointsOpen(state).filter((p) => !p.contract && chain.includes(p.about) && (p.followUp === undefined || p.followUp === ticket));
}

/** `fanout record … {"addressed":[n,…]}`: the reviewer of the `about` ticket (or of its follow-up) says the head it APPROVES addresses the point. Pure check + transition; throws `[addressed-*]`. */
export function settleAddressed(state: FanoutState, ticketId: string, ids: number[], a: { head: string; tree: string | null; verdict: string; by: string; now: string }): FanoutState {
  if (!ids.length) return state;
  if (a.verdict !== 'approve') openPointRefuse('addressed-not-approved', `"addressed" is part of an APPROVAL: you record changes-requested, so no point is addressed (name them again on the head you approve)`);
  const list = openPointsOf(state);
  const next = list.map((p) => ({ ...p }));
  for (const n of ids) {
    const p = list.find((x) => x.id === n);
    if (!p) return openPointRefuse('addressed-unknown', `"addressed" names open point ${n}, which does not exist (points: ${list.map((x) => x.id).join(', ') || 'none'})`);
    if (p.status !== 'open') return openPointRefuse('addressed-unknown', `open point ${n} is already settled (${p.settled?.how})`);
    if (p.contract) return openPointRefuse('addressed-unknown', `open point ${n} is a contract point (#733): the loop settles it when the plan step has answered and the consumer's reviewer has read the new head`);
    if (!followChain(state, ticketId).includes(p.about)) return openPointRefuse('addressed-wrong-ticket', `open point ${n} is about ${p.about}: it is addressed by ${p.about}'s reviewer (or its follow-up's), not ${ticketId}'s`);
    if (p.followUp !== undefined && p.followUp !== ticketId) return openPointRefuse('addressed-wrong-ticket', `open point ${n} is carried by the follow-up ${p.followUp}: its reviewer addresses it`);
    if (ticketId === p.about && p.aboutHead && (p.aboutHead.startsWith(a.head) || a.head.startsWith(p.aboutHead) || sameContent(p.aboutHead, p.aboutTree, a.head, a.tree))) {
      return openPointRefuse('addressed-same-head', `open point ${n} was raised when ${p.about} was at ${p.aboutHead.slice(0, 12)}, the head you read: only a NEW head of ${p.about} can address it (the loop orders its implementer; you are woken on the new head)`);
    }
    const i = next.findIndex((x) => x.id === n);
    next[i] = { ...next[i], status: 'settled', settled: { how: 'addressed', at: a.now, by: a.by, ticket: ticketId, head: a.head } };
  }
  return { ...state, openPoints: next, updatedAt: a.now };
}

/** A decision on point `n`: the loop's fixed rule, or the coordinator's reason. Listed in the closing report. */
export function decideOpenPoint(state: FanoutState, n: number, a: { by: string; text: string; now: string }): FanoutState {
  const list = openPointsOf(state);
  const p = list.find((x) => x.id === n);
  if (!p) return openPointRefuse('open-point-unknown', `open point ${n} does not exist (points: ${list.map((x) => x.id).join(', ') || 'none'})`);
  if (p.status !== 'open') return openPointRefuse('open-point-unknown', `open point ${n} is already settled (${p.settled?.how})`);
  const text = a.text.replace(/\r\n/g, '\n').trim();
  if (!text || text.length > OPEN_POINT_TEXT_MAX || OP_CTRL.test(text)) return openPointRefuse('open-point-reason-blank', `--decide ${n} needs a written reason in printable words (the report lists each decision with it)`);
  return { ...state, openPoints: list.map((x) => (x.id === n ? { ...x, status: 'settled' as const, settled: { how: 'decided' as const, at: a.now, by: a.by, text } } : x)), updatedAt: a.now };
}

/** `about` is merged and the point has no follow-up yet: ticket `<about>-op<n>` (todo, `followUpOf` = about, `fixes` = [op-n], in the plan) carries it; `start` gives it an implementer. Idempotent. */
export function openFollowUp(state: FanoutState, n: number, now: string): FanoutState {
  const p = openPointsOf(state).find((x) => x.id === n);
  if (!p || p.status !== 'open' || p.followUp) return state;
  const id = followUpIdOf(p);
  let s = state;
  if (!s.tickets[id]) {
    const base = s.tickets[p.about];
    const text = [
      `Follow-up of ${p.about} (already merged) — open point ${n}, raised by ${p.from}:`,
      '',
      p.text,
      '',
      `Address it in code on this branch (cut from ${s.target}); ${p.from} stays blocked until your reviewer approves with the point listed as addressed.`,
      ...(base?.specText ? ['', `The text of ${p.about}, for context:`, base.specText.trim()] : base?.spec ? ['', `Spec of ${p.about}: ${base.spec}`] : []),
    ].join('\n');
    s = applyTicketPatchCore(s, id, { spec: `open point ${n} of ${p.from} about ${p.about}`.slice(0, 200), status: 'todo', dependsOn: [], followUpOf: p.about, fixes: [openPointRef(n)] }, now, { specText: text.slice(0, 20_000) });
  }
  if (s.plan && !s.plan.tickets.includes(id)) s = setPlan(s, [id], 'add', now);
  return { ...s, openPoints: openPointsOf(s).map((x) => (x.id === n ? { ...x, followUp: id } : x)), updatedAt: now };
}

// ── #744 — what a point about a MERGED ticket owes before a follow-up opens ──────────────────────────────────────
/** The head of `about` the raiser TESTED (`--at`, else what it was built on) when it is not the content `about` has NOW (merged, else its current head): the point may describe what a later head already fixed. null = nothing says so, or the point is a contract point / already carried by a follow-up / settled. */
export function staleTestedHead(state: FanoutState, p: Pick<OpenPoint, 'from' | 'about' | 'testedHead' | 'followUp' | 'contract' | 'status'>): { tested: string; current: string } | null {
  if (p.contract || p.followUp || p.status !== 'open') return null;
  const about = state.tickets[p.about];
  const from = state.tickets[p.from];
  if (!about || !from) return null;
  const current = about.status === 'merged' ? about.mergedHead ?? about.head : about.head;
  const tested = p.testedHead ?? from.builtOn?.[p.about] ?? null;
  if (!tested || !current) return null;
  const testedTree = p.testedHead ? null : from.builtOnTree?.[p.about] ?? null;
  const currentTree = about.status === 'merged' ? about.mergedTree ?? about.tree : about.tree;
  return sameContent(tested, testedTree, current, currentTree) ? null : { tested, current };
}
/** The loop asks `from`'s implementer to re-run on the merged head: `recheck` = what was asked (n asks, the head). */
export function askRecheck(state: FanoutState, n: number, a: { head: string; now: string }): FanoutState {
  const p = openPointsOf(state).find((x) => x.id === n);
  if (!p || p.status !== 'open') return state;
  return { ...state, openPoints: openPointsOf(state).map((x) => (x.id === n ? { ...x, recheck: { head: a.head, at: a.now, n: (x.recheck?.n ?? 0) + 1 } } : x)), updatedAt: a.now };
}
/** The loop went on without the answer (2 asks): the follow-up opens as before — the point is tested by a carrier and its reviewer. */
export function markRecheckUnanswered(state: FanoutState, n: number, now: string): FanoutState {
  return { ...state, openPoints: openPointsOf(state).map((x) => (x.id === n && x.recheck ? { ...x, recheck: { ...x.recheck, answer: 'unanswered' as const } } : x)), updatedAt: now };
}
/** `fanout open-point --recheck <n>=still|gone`: the raiser's word after re-running on the merged head. `gone` settles the point (decided: withdrawn, listed in the report); `still` lets the loop open the follow-up. Under seatRecords=on only `from`'s own implementer, vouched by the host. */
export function answerRecheck(state: FanoutState, n: number, a: { answer: 'still' | 'gone'; callerId: string | null; callerVouched?: boolean; now: string }): FanoutState {
  const list = openPointsOpen(state);
  const p = list.find((x) => x.id === n);
  if (!p) return openPointRefuse('recheck-unknown', `open point ${n} is not open (open points: ${list.map((x) => x.id).join(', ') || 'none'})`);
  if (!p.recheck || p.recheck.answer) return openPointRefuse('recheck-not-asked', `the loop did not ask ${p.from} to re-check point ${n}${p.recheck?.answer ? ` (already answered: ${p.recheck.answer})` : ''}`);
  const t = state.tickets[p.from];
  if (seatRecordsOn(state)) {
    if (a.callerVouched !== true) return openPointRefuse('recheck-caller', `the host could not vouch for ${a.callerId ?? 'this session'}: only ${p.from}'s implementer, from its live session, answers the re-check`);
    if (!a.callerId || t?.implementer !== a.callerId) return openPointRefuse('recheck-caller', `only ${p.from}'s implementer (${t?.implementer ?? 'none recorded'}) answers the re-check of point ${n}; you are ${a.callerId ?? 'not identified'}`);
  }
  if (a.answer === 'still') return { ...state, openPoints: openPointsOf(state).map((x) => (x.id === n ? { ...x, recheck: { ...x.recheck!, answer: 'still' as const } } : x)), updatedAt: a.now };
  return { ...state, openPoints: openPointsOf(state).map((x) => (x.id === n ? { ...x, recheck: { ...x.recheck!, answer: 'gone' as const }, status: 'settled' as const, settled: { how: 'decided' as const, at: a.now, by: a.callerId ?? p.from, text: `withdrawn by ${p.from}: re-run on the merged head ${p.recheck!.head.slice(0, 12)} of ${p.about}, it no longer reproduces` } } : x)), updatedAt: a.now };
}
export const renderRecheckOrder = (p: OpenPoint, target: string, n: number, merged = true): string => [
  `RECHECK POINT ${p.id}${n > 1 ? ` (ask ${n}: no answer yet)` : ''} — ${p.about} has moved since the head you tested: it is now at ${(p.recheck?.head ?? '').slice(0, 12)}${merged ? ' (merged)' : ''}. You left this point about it:`,
  p.text,
  `${merged ? `Merge ${target} into your branch (MERGE COMMIT)` : `Bring ${p.about}'s current head into your branch (MERGE COMMIT)`}, re-run what failed, then run \`orchestra fanout open-point --recheck ${p.id}=gone\` if it no longer reproduces (the point is withdrawn) or \`--recheck ${p.id}=still\` if it does (${merged ? 'a follow-up ticket is opened for it' : `${p.about}'s implementer is ordered`}). Do not wait for anything else; two asks without an answer let the loop go on.`,
].join('\n');
/** Open follow-up carriers that carry NOTHING of their own: the implementer signalled a head with no PR (no diff can open one) and says nothing is to change — their reviewer verifies the claim (#744). */
export function emptyClaimPoints(state: FanoutState, ticket: string): OpenPoint[] {
  const t = state.tickets[ticket];
  if (!t || !t.followUpOf || t.pr !== null || !t.head || t.status !== 'started') return [];
  return openPointsOpen(state).filter((p) => !p.contract && p.followUp === ticket);
}

// ── what the seats read ────────────────────────────────────────────────────────────────────────────────────────
/** The reviewer's brief section: the points it can address (ids to cite in `"addressed"`). '' when there are none (the brief stays byte-identical). */
export function renderPointsForReviewer(state: FanoutState, ticket: string): string {
  const ps = addressablePoints(state, ticket);
  if (!ps.length) return '';
  const claim = emptyClaimPoints(state, ticket);
  return [...(claim.length ? [`## Claim to verify — NOTHING TO CHANGE`, `The implementer of this follow-up pushed NO commit: its branch holds nothing beyond ${state.target}, so there is no diff and no PR. It says the point(s) below need no change (already fixed on the current head, or not reproducible). Verify it yourself, never on its word: re-run what the point names on the CURRENT head (a fresh database where the point says so), find the commit that already fixes it and cite its sha. Proven → record approve with "addressed":[${claim.map((p) => p.id).join(',')}] (the point settles "verified, nothing to change" and this follow-up leaves the run, never as merged). Not proven → record changes-requested with the finding that says what the fix must be; the implementer is sent back.`, ''] : []),`## Open points about this ticket (raised by other tickets — they block them until you settle them)`,
    ...ps.map((p) => `- point ${p.id}, from ${p.from}: ${p.text.replace(/\s+/g, ' ')}`),
    'When you APPROVE a head that addresses one of them (a NEW head: not the one the point was raised on), list its number in the record\'s "addressed":[n,…]; a point the code still does not address is a finding.'].join('\n');
}
/** The order the loop sends the `about` ticket's implementer. */
export function renderPointOrder(state: FanoutState, p: OpenPoint, n: number): string {
  return [
    `OPEN POINT ${p.id} — ${p.from} left a point about your ticket ${p.about}${n > 1 ? ` (order ${n}: your head has not moved since)` : ''}:`,
    p.text,
    `Address it in code on your branch, push, then run \`orchestra fanout status ${p.about} pushed "<new head sha>"\`. Your reviewer reads the new head and approves with the point listed as addressed; ${p.from} and ${p.about} stay blocked until then. If the point is wrong, say so with \`orchestra fanout status ${p.about} blocked "<why>"\` — the loop's fixed rule (the reversible option) closes it after two orders.`,
  ].join('\n');
}
/** The closing report's lines: every point, how it settled. */
export function reportPointLine(p: OpenPoint): string {
  const how = p.status === 'open' ? 'STILL OPEN' : p.settled!.how === 'addressed' ? `addressed on ${p.settled!.ticket} at ${(p.settled!.head ?? '').slice(0, 12)}` : `decided by ${p.settled!.by}: ${(p.settled!.text ?? '').replace(/\s+/g, ' ').slice(0, 200)}`;
  if (p.contract) return `  #${p.id} contract ${p.contract.contract} v${p.contract.version} held by ${p.from} (${p.contract.phase}${p.contract.answer ? `, plan step: ${p.contract.answer.decision} — ${p.contract.answer.reason.replace(/\s+/g, ' ').slice(0, 160)}` : ''}) — ${how}`;
  return `  #${p.id} ${p.from} → ${p.about}${p.followUp ? ` (follow-up ${p.followUp})` : ''}: ${p.text.replace(/\s+/g, ' ').slice(0, 200)} — ${how}`;
}

export type { TicketState };
