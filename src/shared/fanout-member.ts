// #724 — the STAR topology of a fanout run, enforced: a member (implementer, reviewer, plan agent) of a run whose coordinator is the no-agent loop talks to that coordinator ONLY.
// Pure + the one journal write. The three channels: `orchestra fanout …` verbs (write a fact, ping the loop themselves), git / GitHub (facts the loop reads; they wake nobody), and the raw bus `send`, which this module refuses.
import { coordinatorOf, type RunNode } from './run-position.ts';
import { journalFromVerb } from './fanout-loop-events.ts';

export const MEMBER_SEND_REFUSAL = 'fanout-member-send';

/** A workspace record as the store-less CLI reads it: run position + the no-agent mark of #612. */
export type FanoutNode = RunNode & { noAgent?: boolean };

/** The loop coordinator of `handle` when it is a MEMBER of a fanout run (its direct coordinator is a no-agent workspace), else null. Non-fanout runs are never touched. */
export function fanoutCoordinatorOf(handle: string, lookup: (id: string) => FanoutNode | undefined): string | null {
  const me = lookup(handle);
  if (!me) return null;
  const c = coordinatorOf(me, lookup);
  return c && c.noAgent === true ? c.id : null;
}

/** #724 — is `run` led by the Boucle? Its coordinator (the workspace whose id is the run id) is a no-agent workspace — the same mark as the send refusal, never a file the run happens to hold. */
export const isLoopRun = (run: string, lookup: (id: string) => FanoutNode | undefined): boolean => lookup(run)?.noAgent === true;

/** The refusal of a raw send from a fanout member to anyone but its loop coordinator (null = allowed). `recipient` = the canonical workspace id, null = a broadcast to the run. */
export function memberSendRefusal(i: { sender: string; kind: string; recipient: string | null; lookup: (id: string) => FanoutNode | undefined }): string | null {
  const coordinator = fanoutCoordinatorOf(i.sender, i.lookup);
  if (!coordinator || i.recipient === coordinator) return null;
  return `refused: [${MEMBER_SEND_REFUSAL}] you are a member of a fanout run led by the loop (${coordinator}): a raw \`orchestra bus send --type ${i.kind}\` to ${i.recipient ?? 'the run (a broadcast)'} is refused — the loop is your only correspondent. `
    + 'Use `orchestra fanout nominate <ticket>` (a candidate is ready), `orchestra fanout status <ticket> <code> [note]` (progress, a question, a final report) or `orchestra fanout record` (a reviewer\'s verdict): each pings the loop itself.';
}

/** Does a member's inbox admit this message? Only the loop coordinator's addressed orders reach a member of a fanout run; a reader outside a fanout run admits everything. */
export function inboxAdmits(i: { reader: string; sender: string; lookup: (id: string) => FanoutNode | undefined }): boolean {
  const coordinator = fanoutCoordinatorOf(i.reader, i.lookup);
  return !coordinator || i.sender === coordinator;
}

/** Best effort (the verb's own refusal never depends on it): the typed event of a refused raw send, in the run's `events.jsonl`. */
export function journalMemberRefusal(home: string, run: string, i: { sender: string; kind: string; recipient: string | null }, now: string): void {
  journalFromVerb(home, run, 'cli:send-refused', { kind: 'refusal', reason: MEMBER_SEND_REFUSAL, actor: i.sender, type: i.kind, to: i.recipient ?? 'run' }, now);
}

/** #728 — a member's Agent/Task call carried a `model` other than its run's: the hook denied it and says so here (best effort). `asked` / `allowed` are model ids (the hook strips everything else). */
export function journalSubagentModelRefused(home: string, run: string, i: { actor: string; asked: string; allowed: string }, now: string): void {
  journalFromVerb(home, run, 'cli:subagent-model-refused', { kind: 'subagent-model-refused', reason: 'model-not-the-runs', actor: i.actor, asked: i.asked, allowed: i.allowed || 'session' }, now);
}

// ── the member verbs (`fanout nominate`, `fanout status`) ───────────────────────────────────────────────────────
/** `fanout status <ticket> <code>`: the progress codes a member may send; `ask` is a question, `done` the reviewer's final report. */
export const STATUS_CODES = ['progress', 'pushed', 'fixed', 'connected', 'synced', 'blocked', 'ask', 'done'] as const;
export type StatusCode = (typeof STATUS_CODES)[number];
/** The bus kind each code travels as: a question for `ask`, the host-counted completion for `done`, a status for the rest. */
export const kindOfCode = (c: StatusCode): 'status' | 'question' | 'worker_done' => (c === 'ask' ? 'question' : c === 'done' ? 'worker_done' : 'status');
