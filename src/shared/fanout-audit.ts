// `orchestra fanout audit <run>` — the journal read back: a per-ticket timeline and a run summary with EXACT counts per kind. Pure over the events (src/shared/fanout-loop-events.ts) and the titles of state.json;
// the verb (src/cli/fanout-audit.ts) reads the files. A count never reads prose: it counts events, and an event printed again by the log's repeat (`repeat: n`) is counted once.
import type { LoopEvent } from './fanout-loop-events.ts';
import type { AfterEnd } from './fanout-after-end.ts';
import { NO_REPORT_LINE, NO_REPORT_WORDING } from './junit.ts';
import { renderRunStages, renderTicketStages, stagesSummary, ticketStages, type StagesSummary } from './fanout-audit-stages.ts';
import { commandSummary, renderCommandTotals, renderTicketCommands, type CommandSummary } from './fanout-audit-commands.ts';
import type { CommandRecord } from './fanout-commands.ts';

export interface AuditTicket { id: string; title: string | null; status: string | null; /** several repositories: the ticket's own */ repo?: string; /** the state's `ci.unproven` */ unproven?: Array<{ name: string; job: string; pr: number }> }
export interface AuditInput { run: string; file: string; events: LoopEvent[]; bad: number; tickets: AuditTicket[]; /** loop.json's counter of the journal writes that failed (the journal cannot count its own gaps); absent = no loop.json / none */ journalFailed?: { count: number; reported?: number; last: string; at: string } | null; /** #788 rule 4 — what the members did after the run's release (computed by the verb from loop.json `ended` + the transcripts); absent = the run was not released (an older loop, or it never ended) */ afterEnd?: AfterEnd | null; /** #1155 — the clock an unmerged ticket's stages run to (absent = the journal's last line) */ now?: string; /** #1155 — the whole journal, when `events` is one ticket's: its stages read the others (merges, points) */ stageEvents?: LoopEvent[]; /** #1156 — the run's commands.jsonl; null = the run has none (« not measured »); absent = the caller did not read it, nothing is said */ commands?: CommandRecord[] | null }
export interface PauseSpan { by: string; from: string; to: string | null; ms: number | null; actor?: string }
export interface AuditSummary {
  /** #1155 — where each ticket's time went and what was lost (fanout-audit-stages.ts, the overlap rule there) */
  stages: StagesSummary;
  events: number; repeats: number; badLines: number; passes: number; from: string | null; to: string | null; exit: number | null; endReason: string | null;
  tickets: { total: number; merged: number; parked: number; other: number };
  orders: { total: number; byType: Record<string, number>; /** #1152 — corrections batches of a review on a head the author had already replaced (reason `replaced-head`); absent = none */ replacedHead?: number; /** #856 — the SYNC orders the loop sent on ITS OWN reading of a CONFLICTING PR (reason `conflicting`); absent = none (a delivery's `merge-conflict` order is in `byType.sync` only) */ conflicting?: number };
  wakes: { total: number; byRole: Record<string, number> };
  idle: { total: number; byAction: Record<string, number> };
  /** #731 — what each wake / order PRODUCED (no-turn | running | ended-without-action), and the decisions taken on it: the one explicit re-order, the escalation (its last rung) */
  wakeOutcomes: { total: number; byOutcome: Record<string, number> };
  reorders: { total: number; byRole: Record<string, number>; /** the order each one repeats (connect | nominate | sync | rebase | fix) */ byOrder: Record<string, number> };
  escalations: { total: number; byRole: Record<string, number> };
  /** #751 — « fixed » on an unchanged head = a re-read of the SAME head by its reviewer; a ticket with no state change for the watch's N minutes: its `escalate` events (reason `no-state-change`) and how many re-dispatched what its turn named */
  stalls: { rereads: number; escalations: number; redispatched: number };
  /** #771 — the deadline ladder, rung by rung (ask → replace → park), by the state it fired in and by the kind of actor that was silent */
  ladder: { total: number; byStep: Record<string, number>; byState: Record<string, number>; byActor: Record<string, number> };
  /** #747 — how each loop order reached its member (`prompt` = in the member's turn itself, `bus` = mail + the host's 5-min wake), whether the host took it, the waits the loop took for the host's wake instead of reading "no turn", and the members it counted as working (a live background job / container) instead of idle */
  deliveries: { total: number; byPath: Record<string, number>; failed: number; fallbacks: number };
  deliveryWaits: { total: number; byRole: Record<string, number> };
  /** #774 rule 4 — the receipts the loop read (`receipt`: the member acked the lot holding an order), the waits for an ACK (`delivery-wait` `order-unacked`) and the ones raised past the bound (`order-unacked-escalated`) */
  receipts: { total: number; unackedWaits: number; escalated: number };
  working: { total: number; by: Record<string, number> };
  replacements: { total: number; byRole: Record<string, number>; byReason: Record<string, number>; /** `role:reason` — "implementer:died" vs "implementer:orders-without-new-head" */ byRoleReason: Record<string, number> };
  starts: { first: number; respawn: number };
  holds: { admission: number; released: number };
  /** #744 — `deadlock-break` events as the journal holds them, said-again lines included (the loop says an unbroken hold every pass), and the DISTINCT points they name: two numbers, never one for both */
  deadlockBreaks: number;
  deadlockPoints: string[];
  refusals: { total: number; byReason: Record<string, number> };
  /** #728 — Agent/Task calls of a member denied for a `model` other than the run's: the bench check wants 0 */
  subagentModels: { refused: number; byModel: Record<string, number> };
  records: { total: number; approve: number; changesRequested: number; findings: Record<string, number>; actions: Record<string, number> };
  downgrades: { total: number; items: string[] };
  asToday: { answers: number; met: number; unmet: number };
  /** #749 (criteriaTests=on) — present ONLY when the journal holds a `criteria-map`: the numbered criteria asked a test, those that had one, the reviewer's runs (green / red), and the approvals recorded with a criterion lacking its test (the rule makes it 0: anything else is a break) */
  criteriaTests?: { reviews: number; criteria: number; withTest: number; green: number; red: number; approvalsMissingTest: number; /** #1153 — criteria a verdict marked pending on CI (neither green nor missing); present only when one was */ pending?: number };
  /** #753 rule 1 — where each criterion's proof came from, present ONLY when a `criteria-map` carries `sources` (a reviewer that cites CI) or the loop checked a CI claim: `ran` (the reviewer ran it), `ci` (a named test passed in a CI job of the head), `notRunnable` (neither: a BLOCKING finding), and the loop's own check of the `ci` claims through the forge (`ciVerified` / `ciRefused`) */
  criteriaSources?: { ran: number; ci: number; notRunnable: number; ciVerified: number; ciRefused: number; /** #773 — why each `ran` was a local run (path-filter | ci-pending | outside-ci; `unstated` = recorded without a reason); sums to `ran` */ ranWhy: Record<string, number>; /** #794 — what the LOOP read in the CI log of the head (present ONLY when a `criteria-ci` `read` / `no-run` is journaled): reviews read, criteria it proved itself from the log (`loopCi`), local runs its read agreed with (`reviewerRan`), claims its read refused (`disagreements`, by `claim>read`), approvals held for a head with no run */ loopRead?: { reviews: number; loopCi: number; reviewerRan: number; disagreements: number; disagreementsBy: Record<string, number>; noRun: number; /** #929 — criterion reads that found NO JUnit report (« this CI publishes no readable test results »), counted per `read` / `pre-read` event */ noReport: number; /** #929 — run-start probes that found NO JUnit artifact on the target branch's latest CI runs (`no-report-at-start`, once per run) */ noReportAtStart: number; /** #794 round 2 — BEFORE the review order: heads whose CI log the loop read (`preReads`), criteria it proved by CI then (`preProven`) and left to the reviewer (`preLeft`), review orders sent while the CI still ran (`waits`, #1153), CI readings sent to the reviewer that waited (`readings`) and the waits that ran out (`waitExpired`) */ preReads: number; preProven: number; preLeft: number; waits: number; readings: number; waitExpired: number } };
  /** #753 rule 2 — containers held by WAITING members: the asks the loop sent (the second ask of a member counts again), the containers counted at those asks, the members seen with none after an ask (`freed`), the ones still holding them a settle time later (`stillHeld`), by wait class */
  containers: { asked: number; held: number; freed: number; stillHeld: number; byWait: Record<string, number> };
  /** #753 rule 3 — tickets parked `disagreement`: the same finding open through 3 reviews of one head, no new head, no « fixed » */
  disagreements: { parked: number; tickets: string[] };
  /** #733 — the answers to the plan's contracts (`met-equivalent` = the intent met another way) and the contract points: how many were asked / amended / confirmed / escalated (the ticket parked) */
  contracts: { answers: number; met: number; metEquivalent: number; unmet: number; points: { opened: number; asked: number; amended: number; confirmed: number; escalated: number; mergedParties: number } };
  choices: { total: number; answeredByLoop: number };
  points: { opened: number; settled: number; decided: number; followUps: number };
  pauses: { total: number; byWho: Record<string, number>; spans: PauseSpan[]; ms: Record<string, number> };
  /** #930 — the loop's own readings of a moved approved head: `carried` = approvals carried to a head whose own patch is the same (no review order), `deltaReviews` = review briefs that carried only the interdiff of a changed own patch. Present ONLY when the journal holds one. */
  approvalCarry?: { carried: number; deltaReviews: number };
  /** #977 — a Boucle DIFFÉRÉE: what it waited for (`notBefore`, `afterClosed`), the checks journaled, whether the release happened and how long the wait was (`waitedMs`: release − since, or last event − since while still waiting), restarts of the wait (`resumed`). Present ONLY when the journal holds a `deferred` event. */
  deferred?: { notBefore: string | null; afterClosed: number[]; since: string | null; checks: number; resumed: number; released: boolean; waitedMs: number; open: number[] };
  /** #756 rule 4 — the Pauses the HOST lifted (`pause-record`, written by the Reprise, so a Pause shorter than a loop pass is counted too): by motive (`memory` / `usage_limit` / `human`…), their length, the members they covered and the ones whose turn they interrupted. Present ONLY when the journal holds one. */
  hostPauses?: { total: number; byMotive: Record<string, number>; ms: number; members: number; interrupted: number; spans: Array<{ since: string; motive: string; ms: number; members: number; interrupted: number }> };
  /** #756 rule 1 — the turns the host started after a Reprise for the members a Pause interrupted (`resume-turn`), by outcome (`sent` / `held` behind Admission / `failed`). Present ONLY when the journal holds one. */
  resumeTurns?: { total: number; byOutcome: Record<string, number> };
  /** #756 rules 2 + 3 — idle readings whose cause is not the plain status: `container-not-work` (a live container of an idle member read as NOT working) and `ended-running` (a `running` row over a turn the session says ended). Present ONLY when the journal holds one. */
  idleReads?: { total: number; byReason: Record<string, number> };
  /** #775 — heads whose CI never dispatched (zero Actions runs while MERGEABLE for the window): `detected`, the re-deliveries (`redeliveries`, by how: close + reopen / dispatch; `failed` = the forge refused), what came of them (`recovered` by the `redelivery` or `itself`) and the heads left `unrecovered`. The forge's own outages are the `external` entry of `pauses`. Present ONLY when the journal holds a `ci-missing`. */
  ciMissing?: { detected: number; redeliveries: number; byVia: Record<string, number>; failed: number; recovered: number; recoveredBy: Record<string, number>; unrecovered: number; tickets: string[] };
  /** #823 — the loop's passes, from its typed `pass` events (present ONLY when the journal holds one): count, median + max duration, and the delay between a mail / member record and the pass that took it (median + max, over the passes a trigger woke). Times in ms. */
  passTimes?: { count: number; medianMs: number; maxMs: number; byReason: Record<string, number>; mailDelays: number; medianDelayMs: number | null; maxDelayMs: number | null };
  parks: Array<{ ticket: string; reason: string; cause: string | null; actor: string | null }>;
  merges: number; reopens: number; adopts: number; ciReruns: number; flaky: number;
  /** checks a ticket was merged without (cut by time, not required by GitHub) */
  unproven: Array<{ ticket: string; pr: string; check: string; job: string }>;
  humanCommands: Array<{ at: string; kind: string; ticket: string | null; what: string }>;
  waits: { started: number; ended: number; expired: number };
  /** `count` = the events the loop could not write (loop.json); `saidInJournal` = how many a later pass said in the journal itself (`error` / `journal-write-failed`, field `lost`) */
  journalWriteFailed: { count: number; saidInJournal: number; last: string | null; at: string | null };
  /** #788 rule 1 — the loop's release of its members at the exit (`end` / `release`): recorded members, archived by the host, STILL LIVE after it (must be none), exits that released; present ONLY when the journal holds one */
  release?: { events: number; members: number; archived: number; left: number; failed: number; /** ended by the host's reaper (the loop died without its own release) */ reaped: number; /** exits that kept the members on purpose (a pause, exit 4) */ kept: number };
  /** #788 follow-up — the PRs the loop (or the host's reaper) closed at the end of a run that did not merge everything (`end` / `close-prs`): events, PRs closed, PRs it could not close, events by the reaper; present ONLY when the journal holds one */
  closedPrs?: { events: number; closed: number; failed: number; reaped: number };
  /** #1014 — the Avis de fin de boucle (`end-notice`): how many were journaled, by outcome (`sent` to the launcher / `no-recipient` / `failed`), and who got it. Present ONLY when the journal holds one. */
  endNotice?: { total: number; sent: number; noRecipient: number; failed: number; to: string | null };
  /** #1152 — review rounds recorded with nothing sent to the author, by why (`skip` / `round-not-sent`). Present ONLY when the journal holds one. */
  unsentRounds?: { total: number; byWhy: Record<string, number> };
  /** #788 rule 4 — tokens and turns of each member AFTER the release (must be 0); present ONLY when the run was released and the verb could read it */
  afterEnd?: AfterEnd;
  /** #1156 — what the members' shell commands cost, per ticket and stage */
  commands?: CommandSummary;
}

const inc = (o: Record<string, number>, k: string, by = 1): void => { o[k] = (o[k] ?? 0) + by; };
const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v));
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const medianOf = (xs: number[]): number => { const a = [...xs].sort((x, y) => x - y); const m = a.length >> 1; return a.length === 0 ? 0 : a.length % 2 ? a[m]! : Math.round((a[m - 1]! + a[m]!) / 2); };
const sortedObj = (o: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

export function summarize(i: AuditInput): AuditSummary {
  const evs = i.events.filter((e) => e.repeat === undefined);
  const ids = [...new Set([...i.tickets.map((t) => t.id), ...i.events.map((e) => e.ticket).filter((t): t is string => typeof t === 'string')])];
  const s: AuditSummary = {
    stages: stagesSummary(i.stageEvents ?? i.events, ids, new Set(i.tickets.filter((t) => t.status === 'merged').map((t) => t.id)), i.now),
    events: evs.length, repeats: i.events.length - evs.length, badLines: i.bad, passes: 0, from: i.events[0]?.ts ?? null, to: i.events.at(-1)?.ts ?? null, exit: null, endReason: null,
    tickets: { total: i.tickets.length, merged: 0, parked: 0, other: 0 },
    orders: { total: 0, byType: {} }, wakes: { total: 0, byRole: {} }, idle: { total: 0, byAction: {} }, wakeOutcomes: { total: 0, byOutcome: {} }, reorders: { total: 0, byRole: {}, byOrder: {} }, escalations: { total: 0, byRole: {} }, stalls: { rereads: 0, escalations: 0, redispatched: 0 }, ladder: { total: 0, byStep: {}, byState: {}, byActor: {} }, deliveries: { total: 0, byPath: {}, failed: 0, fallbacks: 0 }, deliveryWaits: { total: 0, byRole: {} }, receipts: { total: 0, unackedWaits: 0, escalated: 0 }, working: { total: 0, by: {} },
    replacements: { total: 0, byRole: {}, byReason: {}, byRoleReason: {} }, starts: { first: 0, respawn: 0 }, holds: { admission: 0, released: 0 }, deadlockBreaks: 0, deadlockPoints: [],
    refusals: { total: 0, byReason: {} }, subagentModels: { refused: 0, byModel: {} },
    records: { total: 0, approve: 0, changesRequested: 0, findings: {}, actions: {} }, downgrades: { total: 0, items: [] }, asToday: { answers: 0, met: 0, unmet: 0 }, contracts: { answers: 0, met: 0, metEquivalent: 0, unmet: 0, points: { opened: 0, asked: 0, amended: 0, confirmed: 0, escalated: 0, mergedParties: 0 } },
    containers: { asked: 0, held: 0, freed: 0, stillHeld: 0, byWait: {} }, disagreements: { parked: 0, tickets: [] },
    choices: { total: 0, answeredByLoop: 0 }, points: { opened: 0, settled: 0, decided: 0, followUps: 0 },
    pauses: { total: 0, byWho: {}, spans: [], ms: {} }, parks: [], merges: 0, reopens: 0, adopts: 0, ciReruns: 0, flaky: 0, unproven: i.tickets.filter((t) => t.status === 'merged').flatMap((t) => (t.unproven ?? []).map((u) => ({ ticket: t.id, pr: `${t.repo ?? ''}#${u.pr}`, check: u.name, job: u.job }))), humanCommands: [], waits: { started: 0, ended: 0, expired: 0 },
    journalWriteFailed: { count: i.journalFailed?.count ?? 0, saidInJournal: 0, last: i.journalFailed?.last ?? null, at: i.journalFailed?.at ?? null },
  };
  for (const t of i.tickets) { if (t.status === 'merged') s.tickets.merged++; else if (t.status === 'parked') s.tickets.parked++; else s.tickets.other++; }
  const breaks = i.events.filter((e) => e.kind === 'deadlock-break');
  s.deadlockBreaks = breaks.length;
  s.deadlockPoints = [...new Set(breaks.map((e) => str(e.point)))].sort((a, b) => Number(a) - Number(b));
  const passMs: number[] = [], delayMs: number[] = [], passWhy: Record<string, number> = {};
  for (const e of evs) if (e.kind === 'pass' && typeof e.ms === 'number') { passMs.push(e.ms); inc(passWhy, str(e.reason) || '?'); if (typeof e.delayMs === 'number') delayMs.push(e.delayMs); }
  if (passMs.length) s.passTimes = { count: passMs.length, medianMs: medianOf(passMs), maxMs: Math.max(...passMs), byReason: sortedObj(passWhy), mailDelays: delayMs.length, medianDelayMs: delayMs.length ? medianOf(delayMs) : null, maxDelayMs: delayMs.length ? Math.max(...delayMs) : null };
  const open = new Map<string, LoopEvent>(); // pause by `by` → its start
  for (const e of evs) {
    if (typeof e.pass === 'number') s.passes = Math.max(s.passes, e.pass);
    switch (e.kind) {
      case 'order': s.orders.total++; inc(s.orders.byType, str(e.order) || '?'); if (e.order === 'corrections' && e.reason === 'replaced-head') s.orders.replacedHead = (s.orders.replacedHead ?? 0) + 1; if (e.order === 'sync' && e.reason === 'conflicting') s.orders.conflicting = (s.orders.conflicting ?? 0) + 1; break;
      case 'wake': s.wakes.total++; inc(s.wakes.byRole, str(e.role) || '?'); break;
      case 'wake-outcome': s.wakeOutcomes.total++; inc(s.wakeOutcomes.byOutcome, str(e.outcome) || '?'); break;
      case 'reorder': s.reorders.total++; inc(s.reorders.byRole, str(e.role) || '?'); if (e.order) inc(s.reorders.byOrder, str(e.order)); break;
      case 'escalate': s.escalations.total++; inc(s.escalations.byRole, str(e.role) || '?'); if (e.reason === 'no-state-change') { s.stalls.escalations++; if (e.to === 'redispatch') s.stalls.redispatched++; } break;
      case 'reread': s.stalls.rereads++; break;
      case 'ladder': s.ladder.total++; inc(s.ladder.byStep, str(e.act) || '?'); inc(s.ladder.byState, str(e.state) || '?'); inc(s.ladder.byActor, str(e.role) || '?'); break;
      case 'deliver': s.deliveries.total++; inc(s.deliveries.byPath, str(e.path) || '?'); if (e.ok === false) s.deliveries.failed++; if (str(e.reason).startsWith('fallback')) s.deliveries.fallbacks++; break;
      case 'delivery-wait': s.deliveryWaits.total++; inc(s.deliveryWaits.byRole, str(e.role) || '?'); if (e.reason === 'order-unacked') s.receipts.unackedWaits++; else if (e.reason === 'order-unacked-escalated') s.receipts.escalated++; break;
      case 'receipt': s.receipts.total++; break;
      case 'deferred': { // #977
        const d = (s.deferred ??= { notBefore: null, afterClosed: [], since: null, checks: 0, resumed: 0, released: false, waitedMs: 0, open: [] });
        const ph = str(e.phase);
        if (ph === 'start') { d.notBefore = typeof e.notBefore === 'string' ? e.notBefore : d.notBefore; if (Array.isArray(e.afterClosed)) d.afterClosed = (e.afterClosed as unknown[]).map(Number); d.since = typeof e.since === 'string' ? e.since : d.since; if (e.resumed === true) d.resumed++; }
        else if (ph === 'check') { d.checks++; if (Array.isArray(e.open)) d.open = (e.open as unknown[]).map(Number); if (d.since) d.waitedMs = Math.max(d.waitedMs, Date.parse(e.ts) - Date.parse(d.since)); }
        else if (ph === 'release') { d.released = true; d.open = []; d.waitedMs = Number(e.waitedMs) || (d.since ? Date.parse(e.ts) - Date.parse(d.since) : 0); }
        break;
      }
      case 'approval-carried': (s.approvalCarry ??= { carried: 0, deltaReviews: 0 }).carried++; break;
      case 'review-brief': if (e.delta === true) (s.approvalCarry ??= { carried: 0, deltaReviews: 0 }).deltaReviews++; break;
      case 'working': s.working.total++; inc(s.working.by, str(e.by) || '?'); break;
      case 'idle': s.idle.total++; inc(s.idle.byAction, str(e.action) || '?'); break;
      case 'replace': s.replacements.total++; inc(s.replacements.byRole, str(e.role) || '?'); inc(s.replacements.byReason, str(e.reason) || '?'); inc(s.replacements.byRoleReason, `${str(e.role) || '?'}:${str(e.reason) || '?'}`); break;
      case 'start': if (e.reason === 'first-start') s.starts.first++; else s.starts.respawn++; break;
      case 'hold': s.holds.admission++; break;
      case 'release-hold': s.holds.released++; break;
      case 'deliver-refused': s.refusals.total++; inc(s.refusals.byReason, str(e.reason) || '?'); break;
      case 'subagent-model-refused': s.subagentModels.refused++; inc(s.subagentModels.byModel, str(e.asked) || '?'); break;
      case 'record': {
        s.records.total++;
        if (e.verdict === 'approve') s.records.approve++; else s.records.changesRequested++;
        for (const f of list(e.findings)) { const [, sev, act] = f.split(':'); inc(s.records.findings, sev ?? '?'); inc(s.records.actions, act ?? '?'); }
        for (const d of list(e.downgraded)) { s.downgrades.total++; s.downgrades.items.push(`${str(e.ticket)}:${d}`); }
        for (const a of list(e.contracts)) { s.contracts.answers++; if (a.endsWith('=met-equivalent')) s.contracts.metEquivalent++; else if (a.endsWith('=met')) s.contracts.met++; else if (a.endsWith('=unmet')) s.contracts.unmet++; }
        for (const a of list(e.ownerCriteria)) { s.asToday.answers++; if (a.endsWith('=met')) s.asToday.met++; else if (a.endsWith('=unmet')) s.asToday.unmet++; }
        break;
      }
      case 'criteria-map': {
        const c = (s.criteriaTests ??= { reviews: 0, criteria: 0, withTest: 0, green: 0, red: 0, approvalsMissingTest: 0 });
        c.reviews++; c.criteria += Number(e.criteriaCount) || 0; c.withTest += Number(e.withTest) || 0;
        if (Number(e.pending) > 0) c.pending = (c.pending ?? 0) + Number(e.pending);
        if (e.ran !== undefined || e.ci !== undefined || e.notRunnable !== undefined) { const x = (s.criteriaSources ??= { ran: 0, ci: 0, notRunnable: 0, ciVerified: 0, ciRefused: 0, ranWhy: {} }); x.ran += Number(e.ran) || 0; x.ci += Number(e.ci) || 0; x.notRunnable += Number(e.notRunnable) || 0; for (const w of Array.isArray(e.ranWhy) ? e.ranWhy.map(String) : Number(e.ran) > 0 ? [`unstated=${Number(e.ran)}`] : []) { const [why, n] = w.split('='); x.ranWhy[why] = (x.ranWhy[why] ?? 0) + (Number(n) || 0); } }
        if (e.verdict === 'approve' && (Number(e.none) || 0) > 0) c.approvalsMissingTest++;
        break;
      }
      case 'criteria-run': { const c = (s.criteriaTests ??= { reviews: 0, criteria: 0, withTest: 0, green: 0, red: 0, approvalsMissingTest: 0 }); c.green += Number(e.green) || 0; c.red += Number(e.red) || 0; break; }
      case 'containers': { const r = str(e.reason); if (r === 'asked') { s.containers.asked++; s.containers.held += Number(e.held) || 0; inc(s.containers.byWait, str(e.wait) || '?'); } else if (r === 'freed') s.containers.freed++; else if (r === 'still-held') s.containers.stillHeld++; break; }
      case 'criteria-ci': { const c = (s.criteriaSources ??= { ran: 0, ci: 0, notRunnable: 0, ciVerified: 0, ciRefused: 0, ranWhy: {} }); if (e.reason === 'verified') c.ciVerified++; else if (e.reason === 'refused') c.ciRefused++;
        else if (e.reason === 'read' || e.reason === 'no-run' || e.reason === 'no-report-at-start' || e.reason === 'pre-read' || e.reason === 'ci-wait' || e.reason === 'ci-reading' || e.reason === 'wait-expired') { const l = (c.loopRead ??= { reviews: 0, loopCi: 0, reviewerRan: 0, disagreements: 0, disagreementsBy: {}, noRun: 0, noReport: 0, noReportAtStart: 0, preReads: 0, preProven: 0, preLeft: 0, waits: 0, readings: 0, waitExpired: 0 }); if (e.reason === 'no-run') l.noRun++; else if (e.reason === 'no-report-at-start') l.noReportAtStart++; else if (e.reason === 'pre-read') { l.noReport += list(e.reads).filter((x) => x.endsWith('=no-report')).length; l.preReads++; l.preProven += Number(e.proven) || 0; l.preLeft += Number(e.left) || 0; } else if (e.reason === 'ci-wait') l.waits++; else if (e.reason === 'ci-reading') l.readings++; else if (e.reason === 'wait-expired') l.waitExpired++; else { l.noReport += list(e.reads).filter((x) => x.endsWith('=no-report')).length; l.reviews++; l.loopCi += Number(e.loopCi) || 0; l.reviewerRan += Number(e.reviewerRan) || 0; for (const d of list(e.disagree)) { l.disagreements++; inc(l.disagreementsBy, d.slice(d.indexOf('=') + 1)); } } }
        break; }
      case 'contract-point': { const r = str(e.reason); if (r === 'opened') s.contracts.points.opened++; else if (r === 'asked') s.contracts.points.asked++; else if (r === 'amended') s.contracts.points.amended++; else if (r === 'confirmed') s.contracts.points.confirmed++; else if (r === 'merged-party-point') s.contracts.points.mergedParties++; break; }
      case 'choice': s.choices.total++; if (e.reason === 'listed-from-ask') s.choices.answeredByLoop++; break;
      case 'point-open': s.points.opened++; break;
      case 'point-settle': s.points.settled++; break;
      case 'recheck': if (e.reason === 'gone') s.points.decided++; break; // #744: a point its raiser withdrew after the re-check is a decision the report lists
      case 'point-decide': s.points.decided++; break;
      case 'follow-up': s.points.followUps++; break;
      case 'pause-record': { const h = (s.hostPauses ??= { total: 0, byMotive: {}, ms: 0, members: 0, interrupted: 0, spans: [] }); const ms = Number(e.durationMs) || 0; h.total++; inc(h.byMotive, str(e.motive) || '?'); h.ms += ms; h.members += Number(e.members) || 0; h.interrupted += Number(e.interrupted) || 0; h.spans.push({ since: str(e.since), motive: str(e.motive) || '?', ms, members: Number(e.members) || 0, interrupted: Number(e.interrupted) || 0 }); break; }
      case 'end-notice': { const n = (s.endNotice ??= { total: 0, sent: 0, noRecipient: 0, failed: 0, to: null }); n.total++; if (e.outcome === 'sent') { n.sent++; n.to = str(e.to) || n.to; } else if (e.outcome === 'no-recipient') n.noRecipient++; else n.failed++; break; }
      case 'resume-turn': { const r = (s.resumeTurns ??= { total: 0, byOutcome: {} }); r.total++; inc(r.byOutcome, str(e.outcome) || '?'); break; }
      case 'idle-read': { const r = (s.idleReads ??= { total: 0, byReason: {} }); r.total++; inc(r.byReason, str(e.reason) || '?'); break; }
      case 'pause': { s.pauses.total++; const by = str(e.by) || '?'; inc(s.pauses.byWho, by); open.set(by, e); break; }
      case 'lift': {
        const by = str(e.by) || '?';
        const start = open.get(by);
        if (start) { open.delete(by); const ms = Date.parse(e.ts) - Date.parse(start.ts); const sp: PauseSpan = { by, from: start.ts, to: e.ts, ms: Number.isFinite(ms) ? ms : null, ...(start.actor ? { actor: String(start.actor) } : {}) }; s.pauses.spans.push(sp); if (sp.ms !== null) inc(s.pauses.ms, by, sp.ms); }
        break;
      }
      case 'park': if (e.reason === 'contract-point-escalated') s.contracts.points.escalated++; if (e.reason === 'disagreement') { s.disagreements.parked++; s.disagreements.tickets.push(str(e.ticket)); } s.parks.push({ ticket: str(e.ticket), reason: str(e.reason), cause: e.cause === undefined ? null : str(e.cause), actor: e.actor === undefined ? null : str(e.actor) }); break;
      case 'merge': s.merges++; break;
      case 'reopen': if (e.reason === 'reopened') s.reopens++; break;
      case 'adopt': s.adopts++; break;
      case 'ci-rerun': s.ciReruns++; break;
      case 'ci-missing': { const c = (s.ciMissing ??= { detected: 0, redeliveries: 0, byVia: {}, failed: 0, recovered: 0, recoveredBy: {}, unrecovered: 0, tickets: [] }); const r = str(e.reason); if (r === 'detected') { c.detected++; if (!c.tickets.includes(str(e.ticket))) c.tickets.push(str(e.ticket)); } else if (r === 'redeliver') { c.redeliveries++; inc(c.byVia, str(e.via) || '?'); } else if (r === 'redeliver-failed') c.failed++; else if (r === 'recovered') { c.recovered++; inc(c.recoveredBy, str(e.by) || '?'); } else if (r === 'unrecovered') c.unrecovered++; break; }
      case 'flaky': s.flaky++; break;
      case 'stall-wait-start': s.waits.started++; break;
      case 'stall-wait-end': s.waits.ended++; break;
      case 'skip': if (e.reason === 'wait-expired') s.waits.expired++; else if (e.reason === 'round-not-sent') { const u = (s.unsentRounds ??= { total: 0, byWhy: {} }); u.total++; inc(u.byWhy, str(e.why) || '?'); } break;
      case 'error': if (e.reason === 'journal-write-failed') s.journalWriteFailed.saidInJournal += typeof e.lost === 'number' ? e.lost : 0; break;
      case 'end': if (e.phase === 'exit') { s.exit = typeof e.exit === 'number' ? e.exit : null; s.endReason = str(e.reason) || null; } else if (e.phase === 'release') { const r = (s.release ??= { events: 0, members: 0, archived: 0, left: 0, failed: 0, reaped: 0, kept: 0 }); r.events++; if (str(e.reason).startsWith('loop-dead')) r.reaped++; r.members += typeof e.members === 'number' ? e.members : 0; r.archived += list(e.released).length; r.left += list(e.left).length; if (str(e.reason).startsWith('release-failed')) r.failed++; } else if (e.phase === 'close-prs') { const c = (s.closedPrs ??= { events: 0, closed: 0, failed: 0, reaped: 0 }); c.events++; c.closed += list(e.closed).length; c.failed += list(e.failed).length; if (str(e.step) === 'reaper') c.reaped++; } else if (e.phase === 'kept') { const r = (s.release ??= { events: 0, members: 0, archived: 0, left: 0, failed: 0, reaped: 0, kept: 0 }); r.kept++; } break;
      default: break;
    }
    if (e.kind === 'command' || ((e.kind === 'pause' || e.kind === 'lift') && e.by === 'human') || ((e.kind === 'park' || e.kind === 'unpark') && e.by === 'command') || (e.kind === 'point-decide' && e.rule === 'coordinator')) {
      s.humanCommands.push({ at: e.ts, kind: e.kind, ticket: e.ticket === undefined ? null : String(e.ticket), what: e.kind === 'command' ? `set ${list(e.keys).join(',')}${e.status ? `=${str(e.status)}` : ''}` : str(e.reason) });
    }
  }
  for (const [by, start] of open) s.pauses.spans.push({ by, from: start.ts, to: null, ms: null, ...(start.actor ? { actor: String(start.actor) } : {}) });
  s.pauses.byWho = sortedObj(s.pauses.byWho); s.orders.byType = sortedObj(s.orders.byType); s.wakes.byRole = sortedObj(s.wakes.byRole); s.idle.byAction = sortedObj(s.idle.byAction); s.wakeOutcomes.byOutcome = sortedObj(s.wakeOutcomes.byOutcome); s.reorders.byRole = sortedObj(s.reorders.byRole); s.reorders.byOrder = sortedObj(s.reorders.byOrder); s.escalations.byRole = sortedObj(s.escalations.byRole); s.ladder.byStep = sortedObj(s.ladder.byStep); s.ladder.byState = sortedObj(s.ladder.byState); s.ladder.byActor = sortedObj(s.ladder.byActor); s.deliveries.byPath = sortedObj(s.deliveries.byPath); s.deliveryWaits.byRole = sortedObj(s.deliveryWaits.byRole); s.working.by = sortedObj(s.working.by);
  s.replacements.byRole = sortedObj(s.replacements.byRole); s.replacements.byReason = sortedObj(s.replacements.byReason); s.replacements.byRoleReason = sortedObj(s.replacements.byRoleReason); s.refusals.byReason = sortedObj(s.refusals.byReason); s.subagentModels.byModel = sortedObj(s.subagentModels.byModel);
  s.containers.byWait = sortedObj(s.containers.byWait); s.records.findings = sortedObj(s.records.findings); s.records.actions = sortedObj(s.records.actions); s.pauses.ms = sortedObj(s.pauses.ms);
  if (s.hostPauses) s.hostPauses.byMotive = sortedObj(s.hostPauses.byMotive);
  if (s.unsentRounds) s.unsentRounds.byWhy = sortedObj(s.unsentRounds.byWhy);
  if (s.resumeTurns) s.resumeTurns.byOutcome = sortedObj(s.resumeTurns.byOutcome);
  if (i.afterEnd) s.afterEnd = i.afterEnd;
  if (s.idleReads) s.idleReads.byReason = sortedObj(s.idleReads.byReason);
  if (i.commands !== undefined) s.commands = commandSummary(i.commands, ids, (ticket) => ticketStages(i.stageEvents ?? i.events, ticket, i.now)); // #1155 owns the stage split
  return s;
}

// ── the timeline ──────────────────────────────────────────────────────────────────────────────────────────────────
const clock = (ts: string): string => ts.slice(11, 19); // HH:MM:SS (UTC, as journaled)
const day = (ts: string): string => ts.slice(0, 10);
const mins = (ms: number): string => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
const kv = (e: LoopEvent, ...keys: string[]): string => keys.filter((k) => e[k] !== undefined && e[k] !== '' && !(Array.isArray(e[k]) && (e[k] as unknown[]).length === 0)).map((k) => `${k}=${Array.isArray(e[k]) ? (e[k] as unknown[]).join(',') : String(e[k])}`).join(' ');

/** One line of the timeline: what happened, with the ids that name it. */
export function describe(e: LoopEvent): string {
  const head = e.head ? `@${str(e.head)}` : '';
  const who = e.actor ? ` → ${str(e.actor)}` : '';
  switch (e.kind) {
    case 'plan': return `${str(e.reason)}${e.tickets ? ` (${list(e.tickets).join(', ')})` : ''}`;
    case 'pass': return `pass took ${(Number(e.ms) / 1000).toFixed(1)}s (${str(e.reason)}) — gh ${str(e.gh)} calls, git ${str(e.git)} calls, slowest: ${str(e.slowest)}`;
    case 'start': return `${str(e.reason)}${who}`;
    case 'order': return `ORDER ${str(e.order)}${e.n ? ` #${str(e.n)}` : ''}${who} ${head} — ${str(e.reason)}${e.upstream ? ` (upstream ${str(e.upstream)})` : ''}${e.findings ? ` [${list(e.findings).join(', ')}]` : ''}`.trim();
    case 'wake': return `WAKE ${str(e.role)}${who} — owing ${str(e.what)}`;
    case 'wake-outcome': return `wake outcome ${str(e.role)}${who} — ${str(e.outcome)} (after the ${str(e.after)}; owing ${str(e.what)})`;
    case 'reorder': return `RE-ORDER ${str(e.role)}${who} — ${str(e.reason)} (owing ${str(e.what)})`;
    case 'escalate': return `ESCALATE ${str(e.role)}${who} — ${str(e.reason)} → ${str(e.to)} (owing ${str(e.what)})`;
    case 'ladder': return `LADDER ${str(e.act)} (${str(e.role)}${who}) — silent ${str(e.quietMin)} min in « ${str(e.state)} », deadline ${str(e.deadlineMin)} min, rung ${str(e.rung)}`;
    case 'reread': return `RE-READ the same head ${head}${who} — ${str(e.reason)} (review ${str(e.review)} re-read, round ${str(e.round)})`;
    case 'deliver': return `DELIVER ${str(e.order) || 'order'}${who} by ${str(e.path)} — ${str(e.reason)}`;
    case 'delivery-wait': return e.reason === 'order-unacked' || e.reason === 'order-unacked-escalated' ? `wait for the ACK of order #${str(e.seq)}${who} — ${str(e.reason)} (owing ${str(e.what)}; nothing counted, nobody replaced)` : `wait for the host's wake${who} — ${str(e.reason)} (owing ${str(e.what)}; ${str(e.graceMin)} min window)`;
    case 'receipt': return `RECEIPT${who} — the member acked the lot holding order #${str(e.seq)} (${str(e.afterMin)} min after it was sent)`;
    case 'working': return `WORKING, not idle${who} — ${str(e.reason)} (session idle ${str(e.idleMin)} min)`;
    case 'idle': return `idle ${str(e.actor)} ${str(e.idleMin)} min — next: ${str(e.action)}`;
    case 'replace': return `REPLACE ${str(e.role)}${e.was ? ` ${str(e.was)}` : ''}${e.actor ? ` → ${str(e.actor)}` : ''} — ${str(e.reason)}${e.because ? ` (${str(e.because)})` : ''}${e.orders ? ` (${str(e.orders)} orders)` : ''}`;
    case 'review-brief': return `${str(e.reason)}${who} ${head}${e.delta === true ? ' (interdiff only)' : ''}`.trim();
    case 'approval-carried': return `APPROVAL CARRIED ${str(e.from)} → ${head} — ${str(e.reason)} (round ${str(e.round)})`;
    case 'record': return `RECORD ${str(e.verdict)} by ${str(e.actor)} ${head} #${str(e.review)} — ${list(e.findings).join(' ') || 'no finding'}${e.downgraded ? ` | DOWNGRADED ${list(e.downgraded).join(' ')}` : ''}${e.ownerCriteria ? ` | as-today ${list(e.ownerCriteria).join(' ')}` : ''}${e.choices ? ` | choices ${list(e.choices).join(' ')}` : ''}${e.addressed ? ` | addressed points ${list(e.addressed).join(',')}` : ''} — open ${str(e.blocking)}B/${str(e.major)}M/${str(e.minor)}m`;
    case 'criteria-map': return `criteria tests mapped ${head} review ${str(e.review)} (${str(e.verdict)}): ${list(e.tests).join(' ')}`;
    case 'criteria-run': return `criteria tests run on ${head} review ${str(e.review)}: ${list(e.runs).join(' ') || 'none run'}`;
    case 'criteria-ci': return `criteria tests: the loop checked the CI claim on ${head} review ${str(e.review)} — ${str(e.reason)}${e.jobs ? ` (${list(e.jobs).join(', ')})` : e.reads ? ` (${list(e.reads).join(' ')})` : ''}`;
    case 'ci-missing': return `CI-MISSING ${str(e.reason)}${who} ${head}${e.via ? ` by ${str(e.via)}` : ''}${e.n ? ` (attempt ${str(e.n)})` : ''}${e.waitedMin !== undefined ? ` — no run for ${str(e.waitedMin)} min` : ''}${e.by ? ` — ${str(e.by)}` : ''}${e.afterMin !== undefined ? `, ${str(e.afterMin)} min after the re-delivery` : ''}${e.cause ? ` — ${str(e.cause)}` : ''}${e.error ? ` — ${str(e.error)}` : ''}`.trim();
    case 'containers': return `CONTAINERS ${str(e.reason)}${who} — waiting (${str(e.wait)}) holding ${str(e.held)}${e.afterMin !== undefined ? `, ${str(e.afterMin)} min after the ask` : ''}`;
    case 'criteria': return `as-today answered ${head} review ${str(e.review)}: ${list(e.answers).join(' ')}`;
    case 'approval-held': return `approval held ${head} — ${str(e.reason)}${e.point ? ` (point ${str(e.point)})` : ''}`;
    case 'point-open': return `POINT ${str(e.point)} opened by ${str(e.from)} about ${str(e.ticket)}`;
    case 'point-settle': return `POINT ${str(e.point)} settled by the approved head`;
    case 'contract-point': return `CONTRACT POINT ${str(e.point)} ${str(e.reason)} — contract ${str(e.contract)}${e.version ? ` v${str(e.version)}` : ''}`;
    case 'point-decide': return `POINT ${str(e.point)} decided (${str(e.rule)}) — ${str(e.reason)}`;
    case 'recheck': return `RECHECK point ${str(e.point)} — ${str(e.reason)}${who}`; // #744
    case 'drop': return `DROP ${str(e.ticket)} — ${str(e.reason)}`; // #744
    case 'follow-up': return `follow-up ${str(e.ticket)} opened for point ${str(e.point)} (about ${str(e.about)})`;
    case 'hold': return `HOLD admission — ${str(e.why)}`;
    case 'release-hold': return 'the held start ended';
    case 'deadlock-break': return `DEADLOCK-BREAK point ${str(e.point)} (${str(e.reason)})`;
    case 'deliver-refused': return `DELIVER-REFUSED ${str(e.reason)} (${str(e.by)}) ${head}${e.detail ? ` — ${str(e.detail)}` : ''}`;
    case 'merge': return `MERGE pr ${e.repo ? str(e.repo) : ''}#${str(e.pr)} ${head}${list(e.unproven).length ? ` — NOT PROVEN: ${list(e.unproven).join(', ')}` : ''}`;
    case 'adopt': return `${str(e.reason)}`;
    case 'pause': return `PAUSE by ${str(e.by)}${e.actor ? ` (${str(e.actor)})` : ''} — ${str(e.reason)}${e.check ? ` check ${str(e.check)}` : ''}${e.detail ? ` — ${str(e.detail)}` : ''}`;
    case 'pause-record': return `HOST PAUSE (${str(e.motive)}, ${str(e.mode)}) since ${str(e.since)} lasted ${mins(Number(e.durationMs) || 0)} — ${str(e.members)} member(s), ${str(e.interrupted)} interrupted`; // #756
    case 'deferred': return str(e.phase) === 'start' ? `DEFERRED ${str(e.reason)} — waits for ${[e.notBefore ? `not before ${str(e.notBefore)}` : '', Array.isArray(e.afterClosed) && (e.afterClosed as unknown[]).length ? `closed: ${(e.afterClosed as unknown[]).map((n) => `#${String(n)}`).join(', ')}` : ''].filter(Boolean).join(' + ')}` : str(e.phase) === 'release' ? `DEFERRED released after ${mins(Number(e.waitedMs) || 0)} — the vague starts` : `DEFERRED check — still waiting for ${str(e.waiting)}`; // #977
    case 'end-notice': return `END NOTICE ${str(e.outcome)}${e.to ? ` to ${str(e.to)}` : ''} (${str(e.how)})`; // #1014
    case 'resume-turn': return `resume turn for ${str(e.actor)} after the Pause: ${str(e.outcome)}`; // #756
    case 'idle-read': return `${str(e.actor)} read idle: ${str(e.reason)}${e.containers ? ` (${str(e.containers)} container(s))` : ''}`; // #756
    case 'lift': return `LIFT by ${str(e.by)}${e.waitedMs ? ` after ${mins(Number(e.waitedMs))}` : ''}`;
    case 'park': return `PARK ${str(e.cause)} — ${str(e.reason)} → who acts: ${str(e.actor) || '?'}`;
    case 'unpark': return `unpark — ${str(e.reason)}`;
    case 'reopen': return `reopen pr ${e.repo ? str(e.repo) : ''}#${str(e.pr)} — ${str(e.reason)}`;
    case 'pr-open': return `${e.repo ? str(e.repo) : ''}#${str(e.pr)} ${head}`;
    case 'head': return `${str(e.reason)} ${head}${e.upstream ? ` (upstream ${str(e.upstream)})` : ''}`;
    case 'nominate': return `${head}`;
    case 'mail': return `${str(e.reason)} from ${str(e.from)}`;
    case 'answer': return `answered ${str(e.actor)}'s question (${str(e.rule)})`;
    case 'choice': return `choice ${e.n ? `#${str(e.n)} ` : ''}recorded (${str(e.reason)})${who}`;
    case 'refusal': return `REFUSED [${str(e.reason)}] ${str(e.type)} from ${str(e.actor)} to ${str(e.to)}`; // #724: a raw send of a fanout member
    case 'subagent-model-refused': return `SUBAGENT MODEL REFUSED ${str(e.asked)} (the run's: ${str(e.allowed)}) by ${str(e.actor)}`; // #728
    case 'ci-rerun': return `${str(e.reason)} ${list(e.checks).join(',')}`.trim();
    case 'flaky': return `flaky ${list(e.checks).join(',') || str(e.check)}`;
    case 'start-check': return `${str(e.reason)}`;
    case 'stall-wait-start': return `${str(e.wait)} (bound ${str(e.boundMin)} min)`;
    case 'stall-wait-end': return `${str(e.wait)} after ${str(e.waitedMin)} min`;
    case 'skip': return `${str(e.reason)}${e.why ? ` — ${str(e.why)} (review ${str(e.review)}) ${head} [${list(e.findings).join(', ')}]` : ''}${e.turn ? ` · turn: ${str(e.turn)}` : ''}${e.upstream ? ` (upstream ${str(e.upstream)})` : ''}`;
    case 'error': return `ERROR ${str(e.reason)}${e.error ? `: ${str(e.error)}` : ''}`;
    case 'diverge': return `${str(e.reason)}`;
    case 'state': return `${str(e.status)} ${head} — ${str(e.why)} · turn: ${str(e.turn)}`;
    case 'end': return `${str(e.phase) || '-'} — ${str(e.reason)}${e.exit !== undefined ? ` (exit ${str(e.exit)})` : ''}`;
    case 'command': return `COMMAND by ${str(e.actor)}: set ${list(e.keys).join(',')}${e.status ? ` status=${str(e.status)}` : ''}${e.decided ? ` decided=${list(e.decided).join(',')}` : ''}`;
    default: return `${e.kind} ${str(e.reason)}`;
  }
}

/** Kinds that only say "still waiting" — a timeline of a ticket keeps them out unless asked (`--all`). */
const QUIET = new Set(['skip', 'state', 'mail', 'pass', 'stall-wait-start', 'stall-wait-end']);

const COLS = (e: LoopEvent): string => `${typeof e.pass === 'number' ? String(e.pass).padStart(4) : '   -'}  ${clock(e.ts)}  ${e.kind.padEnd(15)} `;
export function renderTimeline(events: LoopEvent[], ticket: string, all: boolean): string[] {
  const mine = events.filter((e) => e.ticket === ticket && (all || !QUIET.has(e.kind) || (e.kind === 'skip' && (e.reason === 'wait-expired' || e.reason === 'round-not-sent'))));
  return mine.map((e) => `${COLS(e)}${describe(e)}${e.repeat ? ` (said again ×${str(e.repeat)})` : ''}`);
}

const fmtCounts = (o: Record<string, number>): string => (Object.keys(o).length ? Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ') : 'none');

export function renderSummary(s: AuditSummary, title: string, ticketScope = false): string[] {
  const L: string[] = [];
  L.push(title);
  L.push(`  journal       ${s.events} events${s.repeats ? ` (+${s.repeats} said again, not counted)` : ''}${s.badLines ? `, ${s.badLines} UNREADABLE line(s)` : ''} · ${s.passes} passes · ${s.from ? `${s.from} → ${s.to}` : 'empty'}`);
  if (!ticketScope && s.passTimes) { const p = s.passTimes; const sec = (ms: number): string => `${(ms / 1000).toFixed(1)}s`; L.push(`  pass times    ${p.count} pass(es) · median ${sec(p.medianMs)} · max ${sec(p.maxMs)} · mail→pass delay ${p.medianDelayMs === null ? 'n/a (no mail woke a pass)' : `median ${sec(p.medianDelayMs)} · max ${sec(p.maxDelayMs ?? 0)} over ${p.mailDelays} wake(s)`}`); }
  if (!ticketScope) L.push(`  journal-write-failed  ${s.journalWriteFailed.count}${s.journalWriteFailed.count ? ` event(s) are MISSING from this journal (${s.journalWriteFailed.saidInJournal} of them said in it); last: ${s.journalWriteFailed.last ?? '?'} at ${s.journalWriteFailed.at ?? '?'}` : ''}`);
  if (!ticketScope) L.push(`  end           ${s.exit === null ? 'no exit event (the run is still going, or was killed)' : `exit ${s.exit}${s.endReason ? ` — ${s.endReason}` : ''}`}`);
  if (!ticketScope && s.release) L.push(`  release       ${s.release.archived} of ${s.release.members} member(s) stopped at the exit${s.release.left ? `, ${s.release.left} STILL LIVE (the rule: none)` : ''}${s.release.failed ? `, the host could not release in ${s.release.failed} exit(s)` : ''}${s.release.reaped ? `, ${s.release.reaped} run(s) ended by the host because their loop died` : ''}${s.release.kept ? `, ${s.release.kept} exit(s) kept the members (paused)` : ''}`);
  if (!ticketScope && s.endNotice) L.push(`  end notice    ${s.endNotice.sent ? `sent to ${s.endNotice.to ?? '?'}${s.endNotice.sent > 1 ? ` (${s.endNotice.sent} times: relaunched)` : ''}` : s.endNotice.noRecipient ? 'no launcher to tell' : 'NOT sent (the bus refused it)'}${s.endNotice.failed && s.endNotice.sent ? `, ${s.endNotice.failed} attempt(s) failed` : ''}`);
  if (!ticketScope && s.closedPrs) L.push(`  closed PRs    ${s.closedPrs.closed} open PR(s) closed at the end, branches kept${s.closedPrs.failed ? `, ${s.closedPrs.failed} COULD NOT be closed` : ''}${s.closedPrs.reaped ? ` (${s.closedPrs.reaped} run(s) by the host's reaper)` : ''}`);
  if (!ticketScope && s.afterEnd) L.push(`  after the end ${s.afterEnd.tokens} token(s), ${s.afterEnd.turns} turn(s) of ${s.afterEnd.members} member(s) after ${s.afterEnd.at} (the rule: 0)${s.afterEnd.stillLive.length ? `; STILL LIVE: ${s.afterEnd.stillLive.join(', ')}` : ''}${s.afterEnd.unmeasured.length ? `; unmeasured (no transcript read): ${s.afterEnd.unmeasured.join(', ')}` : ''}${Object.entries(s.afterEnd.byMember).filter(([, v]) => v.tokens + v.turns > 0).map(([ws, v]) => `\n                ${ws}: ${v.tokens} token(s), ${v.turns} turn(s)`).join('')}`);
  if (!ticketScope) L.push(...renderRunStages(s.stages));
  L.push(`  tickets       ${s.tickets.total}: merged ${s.tickets.merged}, parked ${s.tickets.parked}, other ${s.tickets.other}`);
  L.push(`  merges        ${s.merges}   reopened PRs ${s.reopens}   adopted ${s.adopts}`);
  L.push(`  starts        first ${s.starts.first}, respawn after a release ${s.starts.respawn}`);
  L.push(`  orders        ${s.orders.total}: ${fmtCounts(s.orders.byType)}`);
  if (s.orders.replacedHead) L.push(`  replaced head ${s.orders.replacedHead} corrections batch(es) of a review on a head the author had already replaced`);
  if (s.unsentRounds) L.push(`  unsent rounds ${s.unsentRounds.total} review round(s) recorded with nothing sent: ${fmtCounts(s.unsentRounds.byWhy)}`);
  if (s.orders.conflicting) L.push(`  conflicting   ${s.orders.conflicting} SYNC order(s) sent for a PR the forge read CONFLICTING (two readings)`);
  L.push(`  wakes         ${s.wakes.total}: ${fmtCounts(s.wakes.byRole)}   (idle readings ${s.idle.total}: ${fmtCounts(s.idle.byAction)})`);
  L.push(`  wake outcomes ${s.wakeOutcomes.total}: ${fmtCounts(s.wakeOutcomes.byOutcome)}   re-orders ${s.reorders.total}: ${fmtCounts(s.reorders.byRole)}   escalations ${s.escalations.total}: ${fmtCounts(s.escalations.byRole)}`);
  if (s.ladder.total > 0) L.push(`  deadline ladder ${s.ladder.total}: ${fmtCounts(s.ladder.byStep)}   by state: ${fmtCounts(s.ladder.byState)}   by actor: ${fmtCounts(s.ladder.byActor)}`);
  if (s.stalls.rereads + s.stalls.escalations > 0) L.push(`  re-reads      ${s.stalls.rereads} of an unchanged head (« fixed » with no new commit)   no-state-change escalations ${s.stalls.escalations}, re-dispatched ${s.stalls.redispatched}`);
  if (s.receipts.total + s.receipts.unackedWaits + s.receipts.escalated > 0) L.push(`  receipts      ${s.receipts.total} order(s) acked by their member, ${s.receipts.unackedWaits} wait(s) for an ack, ${s.receipts.escalated} still unacked past the bound (never replaced on it)`);
  if (s.deliveries.total + s.deliveryWaits.total + s.working.total > 0) L.push(`  deliveries    ${s.deliveries.total}: ${fmtCounts(s.deliveries.byPath)}, ${s.deliveries.failed} not delivered, ${s.deliveries.fallbacks} by the bus after the prompt was refused   delivery waits ${s.deliveryWaits.total}: ${fmtCounts(s.deliveryWaits.byRole)}   working, not idle ${s.working.total}: ${fmtCounts(s.working.by)}`);
  L.push(`  replacements  ${s.replacements.total}: by role ${fmtCounts(s.replacements.byRole)}; by reason ${fmtCounts(s.replacements.byReason)}`);
  L.push(`  holds         ${s.holds.admission} admission, ${s.holds.released} released`);
  L.push(`  deadlocks     ${s.deadlockPoints.length} point(s) broken${s.deadlockPoints.length ? ` (${s.deadlockPoints.join(', ')})` : ''}, ${s.deadlockBreaks} break event(s) in the journal`);
  L.push(`  refusals      ${s.refusals.total}: ${fmtCounts(s.refusals.byReason)}`);
  L.push(`  subagent model  ${s.subagentModels.refused} refused: ${fmtCounts(s.subagentModels.byModel)}   (an Agent call of a member on a model other than its run's; the bench wants 0 — scripts/fanout-model-trace.mjs counts the rows that ran)`);
  L.push(`  reviews       ${s.records.total} recorded (approve ${s.records.approve}, changes ${s.records.changesRequested}); findings ${fmtCounts(s.records.findings)}; actions ${fmtCounts(s.records.actions)}`);
  L.push(`  downgrades    ${s.downgrades.total}${s.downgrades.items.length ? `: ${s.downgrades.items.join(' ')}` : ''}   (rule 3: an argued fix with no file:line recorded as a MINOR later)`);
  L.push(`  as-today      ${s.asToday.answers} answers: met ${s.asToday.met}, unmet ${s.asToday.unmet}`);
  if (s.criteriaTests) L.push(`  criteria tests ${s.criteriaTests.withTest}/${s.criteriaTests.criteria} criteria with a test over ${s.criteriaTests.reviews} review(s); runs green ${s.criteriaTests.green}, red ${s.criteriaTests.red}${s.criteriaTests.pending ? `, pending on CI ${s.criteriaTests.pending}` : ''}; approvals with a missing test ${s.criteriaTests.approvalsMissingTest} (must be 0)${s.criteriaSources ? `; proofs: ran ${s.criteriaSources.ran}${Object.keys(s.criteriaSources.ranWhy).length ? ` (why: ${fmtCounts(s.criteriaSources.ranWhy)})` : ''}, ci ${s.criteriaSources.ci}, not runnable ${s.criteriaSources.notRunnable}; CI claims the loop checked: ${s.criteriaSources.ciVerified} verified, ${s.criteriaSources.ciRefused} refused` : ''}`);
  if (s.criteriaSources?.loopRead) { const l = s.criteriaSources.loopRead; L.push(`  loop CI read  ${l.reviews} review(s) read in the JUnit reports of the CI by the loop: proved by the loop ${l.loopCi}, local runs it agreed with ${l.reviewerRan}, reviewer claims it refused ${l.disagreements}${Object.keys(l.disagreementsBy).length ? ` (${fmtCounts(l.disagreementsBy)})` : ''}; approvals held for a head with no CI run ${l.noRun}${l.noReportAtStart ? `; at the start the target's CI published no report (${NO_REPORT_LINE})` : ''}${l.noReport ? `; ${l.noReport} criterion read(s) found no report — ${NO_REPORT_WORDING}` : ''}${l.preReads || l.waits || l.waitExpired ? `; BEFORE the review: ${l.preReads} head(s) read (proved by CI ${l.preProven}, left to the reviewer ${l.preLeft}), review orders sent while CI still ran ${l.waits}, CI readings sent to a waiting reviewer ${l.readings}, waits that ran out ${l.waitExpired}` : ''}`); }
  if (s.contracts.answers || s.contracts.points.opened) L.push(`  contracts     ${s.contracts.answers} answers: met ${s.contracts.met}, met-equivalent ${s.contracts.metEquivalent}, unmet ${s.contracts.unmet}; contract points opened ${s.contracts.points.opened}, plan step asked ${s.contracts.points.asked}, amended ${s.contracts.points.amended}, confirmed ${s.contracts.points.confirmed}, escalated (ticket parked) ${s.contracts.points.escalated}, points for merged parties ${s.contracts.points.mergedParties}`);
  L.push(`  containers    held by waiting members: ${s.containers.asked} ask(s) (${s.containers.held} container(s) counted at them${Object.keys(s.containers.byWait).length ? `; by wait ${fmtCounts(s.containers.byWait)}` : ''}), freed ${s.containers.freed}, still held after the settle time ${s.containers.stillHeld}`);
  L.push(`  disagreements ${s.disagreements.parked} parked${s.disagreements.tickets.length ? ` (${s.disagreements.tickets.join(', ')})` : ''}   (the same finding open through 3 reviews of one head: no new head, no « fixed »)`);
  L.push(`  choices       ${s.choices.total} (listed from an agent's question by the loop: ${s.choices.answeredByLoop})`);
  L.push(`  open points   opened ${s.points.opened}, settled ${s.points.settled}, decided ${s.points.decided}, follow-up tickets ${s.points.followUps}`);
  if (s.commands) L.push(renderCommandTotals(s.commands));
  L.push(`  ci            re-runs ${s.ciReruns}, flaky ${s.flaky}`);
  if (s.unproven.length) L.push(`  not proven    ${s.unproven.length} check(s) merged without (not required by GitHub): ${s.unproven.map((u) => `${u.ticket} PR ${u.pr} ${u.check} (job ${u.job})`).join('; ')}`);
  if (s.ciMissing) L.push(`  ci-missing    ${s.ciMissing.detected} head(s) with no Actions run${s.ciMissing.tickets.length ? ` (${s.ciMissing.tickets.join(', ')})` : ''}; re-deliveries ${s.ciMissing.redeliveries}${Object.keys(s.ciMissing.byVia).length ? ` (${fmtCounts(s.ciMissing.byVia)})` : ''}, refused by the forge ${s.ciMissing.failed}; recovered ${s.ciMissing.recovered}${Object.keys(s.ciMissing.recoveredBy).length ? ` (${fmtCounts(s.ciMissing.recoveredBy)})` : ''}, unrecovered ${s.ciMissing.unrecovered}   (external pauses: see pauses)`);
  L.push(`  pauses        ${s.pauses.total}: ${fmtCounts(s.pauses.byWho)}`);
  if (!ticketScope && s.deferred) L.push(`  deferred      waited ${mins(s.deferred.waitedMs)} for ${[s.deferred.notBefore ? `not before ${s.deferred.notBefore}` : '', s.deferred.afterClosed.length ? `${s.deferred.afterClosed.map((n) => `#${n}`).join(', ')} closed` : ''].filter(Boolean).join(' + ') || 'its conditions'} — ${s.deferred.checks} check(s)${s.deferred.resumed ? `, resumed ${s.deferred.resumed}×` : ''}, ${s.deferred.released ? 'released: the vague started' : `STILL WAITING${s.deferred.open.length ? ` (open: ${s.deferred.open.map((n) => `#${n}`).join(', ')})` : ''}`}`);
  if (s.approvalCarry) L.push(`  approvals     ${s.approvalCarry.carried} carried to a head whose own patch did not change (no review order), ${s.approvalCarry.deltaReviews} delta review(s) (brief = the interdiff only)`);
  if (s.hostPauses) {
    L.push(`  host pauses   ${s.hostPauses.total}: ${fmtCounts(s.hostPauses.byMotive)} — ${mins(s.hostPauses.ms)} in all, ${s.hostPauses.members} member(s) covered, ${s.hostPauses.interrupted} turn(s) interrupted${s.resumeTurns ? `; resume turns ${s.resumeTurns.total}: ${fmtCounts(s.resumeTurns.byOutcome)}` : '; resume turns 0'}`);
    for (const p of s.hostPauses.spans) L.push(`                ${p.motive}: since ${p.since} = ${mins(p.ms)} (${p.members} member(s), ${p.interrupted} interrupted)`);
  } else if (s.resumeTurns) L.push(`  resume turns  ${s.resumeTurns.total}: ${fmtCounts(s.resumeTurns.byOutcome)}`);
  if (s.idleReads) L.push(`  idle readings ${s.idleReads.total}: ${fmtCounts(s.idleReads.byReason)} (a live container is not work; a running row over an ended turn reads idle)`);
  for (const p of s.pauses.spans) L.push(`                ${p.by}${p.actor ? ` (${p.actor})` : ''}: ${p.from} → ${p.to ?? 'NOT LIFTED'}${p.ms !== null ? ` = ${mins(p.ms)}` : ''}`);
  L.push(`  parks         ${s.parks.length}${s.parks.length ? `: ${s.parks.map((p) => `${p.ticket} [${p.cause ?? '?'}] ${p.reason} → ${p.actor ?? '?'}`).join('; ')}` : ''}`);
  L.push(`  waits         started ${s.waits.started}, ended ${s.waits.ended}, expired (no longer counted as progress) ${s.waits.expired}`);
  L.push(`  human         ${s.humanCommands.length} command(s)${s.humanCommands.length ? `: ${s.humanCommands.map((c) => `${clock(c.at)} ${c.kind}${c.ticket ? ` ${c.ticket}` : ''} ${c.what}`).join('; ')}` : ''}`);
  return L;
}

export interface AuditView { run: string; summary: AuditSummary; tickets: Array<AuditTicket & { events: number }> }
export function renderAudit(i: AuditInput, o: { ticket?: string; all?: boolean }): string {
  const s = summarize(i);
  const known = new Set(i.tickets.map((t) => t.id));
  const ids = [...i.tickets.map((t) => t.id), ...[...new Set(i.events.map((e) => e.ticket).filter((t): t is string => typeof t === 'string' && !known.has(t)))]];
  const L: string[] = [];
  L.push(`AUDIT ${i.run} — ${i.file}${i.events.length ? ` — ${day(i.events[0].ts)}` : ''}`);
  L.push('');
  const shown = o.ticket ? ids.filter((t) => t === o.ticket) : ids;
  if (o.ticket && !shown.length) return `${L[0]}\n\nno ticket ${o.ticket} in this run (tickets: ${ids.join(', ') || 'none'})\n`;
  for (const id of shown) {
    const t = i.tickets.find((x) => x.id === id);
    L.push(`TICKET ${id}${t?.title ? ` — ${t.title}` : ''}${t?.status ? ` [${t.status}]` : ''}${t?.repo ? ` · ${t.repo}` : ''}`);
    const rows = renderTimeline(i.events, id, !!o.all);
    if (!rows.length) L.push('  (no event)');
    for (const r of rows) L.push(`  ${r}`);
    const split = s.stages.tickets[id];
    if (split) for (const r of renderTicketStages(split)) L.push(`  ${r}`);
    const cost = s.commands?.tickets[id];
    if (cost) for (const r of renderTicketCommands(cost)) L.push(`  ${r}`);
    L.push('');
  }
  if (!o.ticket) {
    const runLevel = i.events.filter((e) => e.ticket === undefined && !QUIET.has(e.kind) && e.kind !== 'stall-wait-start' && e.kind !== 'stall-wait-end');
    if (runLevel.length) { L.push('RUN EVENTS'); for (const e of runLevel) L.push(`  ${COLS(e)}${describe(e)}`); L.push(''); }
  }
  if (o.ticket) L.push(...renderSummary(summarize({ ...i, stageEvents: i.events, events: i.events.filter((e) => e.ticket === o.ticket), tickets: i.tickets.filter((t) => t.id === o.ticket) }), `TICKET SUMMARY — ${o.ticket} (its events only)`, true), '');
  L.push(...renderSummary(s, `RUN SUMMARY — ${i.run}${o.ticket ? ' (the whole run, whatever --ticket says)' : ''}`));
  return `${L.join('\n')}\n`;
}

export function auditJson(i: AuditInput, o: { ticket?: string }): AuditView & { timeline: Record<string, LoopEvent[]>; ticketSummary?: AuditSummary } {
  const s = summarize(i);
  const ids = o.ticket ? [o.ticket] : [...new Set([...i.tickets.map((t) => t.id), ...i.events.map((e) => e.ticket).filter((t): t is string => typeof t === 'string')])];
  return {
    run: i.run, summary: s,
    tickets: ids.map((id) => ({ id, title: i.tickets.find((t) => t.id === id)?.title ?? null, status: i.tickets.find((t) => t.id === id)?.status ?? null, ...(i.tickets.find((t) => t.id === id)?.repo ? { repo: i.tickets.find((t) => t.id === id)!.repo } : {}), events: i.events.filter((e) => e.ticket === id).length })),
    timeline: Object.fromEntries(ids.map((id) => [id, i.events.filter((e) => e.ticket === id)])),
    ...(o.ticket ? { ticketSummary: summarize({ ...i, stageEvents: i.events, events: i.events.filter((e) => e.ticket === o.ticket), tickets: i.tickets.filter((t) => t.id === o.ticket) }) } : {}),
  };
}
