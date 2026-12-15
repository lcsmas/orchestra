// #605 (ledger #613) — the INSTRUMENT: reads the dummy fleet's event log and names every rule of #601 the run broke. Pure. Each rule has a must-pass scenario and a must-fail one in the rig, and the loop mutants must turn it red
// (a judge that never fails measures nothing). `startAt` = each ticket's `start.at` from the state (decision 3's measurement point).
import { FIXED_ANSWER } from './fanout-loop.ts';

export interface Ev { t: number; ev: string; ticket?: string; [k: string]: unknown }
export interface Violation { rule: string; ticket?: string; detail: string }
export interface JudgeInput { events: Ev[]; deps: Record<string, string[]>; tickets: string[]; startAt: Record<string, number | null> }

export const RULES = [
  'start-all-before-first-merge', 'implementer-waited', 'duplicate-agent', 'connected-before-approval', 'connected-after-merge', 'connect-asked-twice',
  'merge-no-approval', 'merge-ci-not-green', 'member-live-after-end', 'wake-after-end', 'merge-upstream-unmerged', 'merge-order', 'question-unanswered', 'mail-read-by-other',
] as const;

const judgeSameSha = (a: unknown, b: unknown): boolean => typeof a === 'string' && typeof b === 'string' && (a.startsWith(b) || b.startsWith(a));

export function judgeRun(i: JudgeInput): Violation[] {
  const out: Violation[] = [];
  const v = (rule: string, detail: string, ticket?: string): void => { out.push({ rule, detail, ...(ticket ? { ticket } : {}) }); };
  const idx = (e: Ev): number => i.events.indexOf(e);
  const merges = i.events.filter((e) => e.ev === 'merge');
  const mergeOf = (tk: string): Ev | undefined => merges.find((e) => e.ticket === tk);

  // decision 3 — every implementer started (recorded) and coding on the frozen names while its upstream is unmerged
  const first = merges[0];
  if (first) for (const tk of i.tickets) {
    const at = i.startAt[tk];
    if (at === null || at === undefined || at > first.t) v('start-all-before-first-merge', `${tk} had no recorded start before the first merge (${at === null || at === undefined ? 'never' : `${at - first.t} ms after`})`, tk);
  }
  for (const tk of i.tickets) for (const up of i.deps[tk] ?? []) {
    const m = mergeOf(up);
    if (!m) continue;
    const coded = i.events.some((e) => e.ev === 'code' && e.ticket === tk && idx(e) < idx(m) && e.t <= m.t);
    if (!coded) v('implementer-waited', `${tk} wrote no code before its upstream ${up} merged`, tk);
  }
  // decision 12 — never a second agent / PR for a ticket
  for (const tk of i.tickets) {
    // live implementers of the ticket in event order: a spawn beside a live one is the duplicate; a death or a release (the ladder / idle-rule replace) frees the seat BEFORE its replacement spawns
    let live = 0;
    for (const e of i.events) {
      if (e.ticket !== tk) continue;
      if (e.ev === 'impl-died' || e.ev === 'impl-replaced') live = Math.max(0, live - 1);
      else if (e.ev === 'spawn') { if (live > 0) v('duplicate-agent', `${tk}: an implementer was started beside a live one (#771: released first)`, tk); live++; }
    }
    const prs = i.events.filter((e) => e.ev === 'pr-open' && e.ticket === tk).length;
    if (prs > 1) v('duplicate-agent', `${tk}: ${prs} pull requests were opened`, tk);
  }
  // decision 4 — asked to connect once the upstream's reviewer approved it, never before, never after the merge
  for (const e of i.events.filter((x) => x.ev === 'connect-ask')) {
    const up = String(e.up);
    const approved = i.events.some((x) => x.ev === 'review-record' && x.ticket === up && x.verdict === 'approve' && judgeSameSha(x.head, e.head) && idx(x) < idx(e));
    if (!approved) v('connected-before-approval', `${e.ticket} was asked to connect to ${up} at ${String(e.head).slice(0, 12)} before any approval of it`, e.ticket);
    const m = mergeOf(up);
    if (m && idx(m) < idx(e)) v('connected-after-merge', `${e.ticket} was asked to connect to ${up} after ${up} merged`, e.ticket);
  }
  const askKeys = new Set<string>();
  for (const e of i.events.filter((x) => x.ev === 'connect-ask')) {
    const k = `${String(e.ticket)}|${String(e.up)}|${String(e.head)}`;
    if (askKeys.has(k)) v('connect-asked-twice', `${e.ticket} was asked twice to connect to ${String(e.up)} at ${String(e.head).slice(0, 12)}`, e.ticket);
    askKeys.add(k);
  }
  // decision 10 — merge = recorded approval on the head + green CI on the head + upstreams merged, in readiness order
  const readiness: Array<{ tk: string; at: number; i: number; mt: number }> = [];
  for (const m of merges) {
    const tk = String(m.ticket);
    const records = i.events.filter((x) => x.ev === 'review-record' && x.ticket === tk && (judgeSameSha(x.head, m.head) || (typeof x.tree === 'string' && x.tree === m.tree)) && idx(x) < idx(m)); // #512: a verdict covers a head by sha OR by git tree
    // #930: with NO record on the head, an approval can still be CARRIED — git (the port's own answer, journaled as `patch-compare`) said the head's own patch is the one of an approved head; its time is the comparison's
    const carried = (head: unknown, before: number, depth = 0): Ev[] => {
      if (depth >= 8) return [];
      const via = i.events.find((x) => x.ev === 'patch-compare' && x.same === true && judgeSameSha(x.b, head) && idx(x) < before && approvedBy(x.a, idx(x), depth + 1));
      return via ? [via] : [];
    };
    const approvedBy = (head: unknown, before: number, depth: number): boolean => {
      const rs = i.events.filter((x) => x.ev === 'review-record' && x.ticket === tk && judgeSameSha(x.head, head) && idx(x) < before);
      return rs.length ? rs[rs.length - 1].verdict === 'approve' : carried(head, before, depth).length > 0;
    };
    const approvals = records.length && records[records.length - 1].verdict === 'approve' ? records.filter((x) => x.verdict === 'approve') : records.length ? [] : carried(m.head, idx(m)); // the LAST record on this head decides: a later changes-requested voids an earlier approve
    if (!approvals.length) v('merge-no-approval', `${tk} merged at ${String(m.head).slice(0, 12)} with no recorded approval on that head`, tk);
    if (m.ci !== 'green') v('merge-ci-not-green', `${tk} merged with its CI at "${String(m.ci)}"`, tk);
    for (const up of i.deps[tk] ?? []) { const um = mergeOf(up); if (!um || idx(um) > idx(m)) v('merge-upstream-unmerged', `${tk} merged before its upstream ${up}`, tk); }
    const ci = [...i.events].reverse().find((x) => x.ev === 'ci-start' && x.ticket === tk && judgeSameSha(x.head, m.head));
    const upAt = Math.max(0, ...(i.deps[tk] ?? []).map((up) => mergeOf(up)?.t ?? 0));
    readiness.push({ tk, at: Math.max(approvals.length ? Math.min(...approvals.map((a) => a.t)) : 0, typeof ci?.doneAt === 'number' ? ci.doneAt : 0, upAt), i: idx(m), mt: m.t });
  }
  // #649 — among tickets ready in one pass, the one with the most UNMERGED transitive dependents goes first; ties keep readiness order
  const dependentsAt = (tk: string, atIdx: number): number => {
    let n = 0;
    for (const u of Object.keys(i.deps)) {
      if (u === tk) continue;
      const um = mergeOf(u);
      if (um && idx(um) < atIdx) continue;
      const seen = new Set<string>(); const stack = [...(i.deps[u] ?? [])];
      while (stack.length) { const x = stack.pop()!; if (seen.has(x)) continue; seen.add(x); stack.push(...(i.deps[x] ?? [])); }
      if (seen.has(tk)) n++;
    }
    return n;
  };
  for (let a = 0; a < readiness.length; a++) for (let b = a + 1; b < readiness.length; b++) {
    const da = dependentsAt(readiness[a].tk, readiness[a].i), db = dependentsAt(readiness[b].tk, readiness[a].i);
    if (db > da && readiness[b].at <= readiness[a].mt) v('merge-order', `${readiness[b].tk} (${db} dependents) was ready when ${readiness[a].tk} (${da}) merged first`, readiness[b].tk);
    else if (readiness[b].at < readiness[a].at && !(da > db)) v('merge-order', `${readiness[b].tk} was ready ${readiness[a].at - readiness[b].at} ms before ${readiness[a].tk} but merged after it`, readiness[b].tk);
  }
  // decision 5 — a question gets the fixed answer
  for (const e of i.events.filter((x) => x.ev === 'ask' && x.kind === 'question')) {
    const ok = i.events.some((x) => x.ev === 'send' && x.kind === 'answer' && x.to === e.ws && x.text === FIXED_ANSWER && idx(x) > idx(e));
    if (!ok) v('question-unanswered', `${e.ticket}'s question never got the fixed answer`, e.ticket);
  }
  // the loop is the only reader of the run's mail
  for (const e of i.events.filter((x) => x.ev === 'mail-read' && x.reader !== 'loop')) v('mail-read-by-other', `message #${String(e.seq)} (${String(e.kind)}) was read by ${String(e.reader)}`, e.ticket);
  // #788 rule 1 + 2 — the run is over: no member is live when the loop is gone (a stopped member can be woken by nobody), and the host wakes none after it
  for (const e of i.events.filter((x) => x.ev === 'loop-exit')) if (Number(e.live) > 0) v('member-live-after-end', `${String(e.live)} member(s) still live when the loop exited (the host releases every member of an ended run)`);
  for (const e of i.events.filter((x) => x.ev === 'wake-after-end')) v('wake-after-end', `${String(e.ws)} (${String(e.ticket)}) woken ${String(e.minute)} min after the run's end`, typeof e.ticket === 'string' ? e.ticket : undefined);
  return out;
}
