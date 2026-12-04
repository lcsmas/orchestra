// `orchestra fanout audit <run> [--ticket <id>] [--all] [--json]` (#717) — the Boucle's journal read back: one timeline per ticket (plan → choices → heads → orders → reviews with their findings → points → holds → merge / park)
// and a run summary with the exact count of every kind. Read-only: `<fanout dir>/<run>/events.jsonl` + the titles in `state.json`; no host, no network, no state lock.
import fs from 'node:fs';
import { FanoutStateError, readState, stateFile } from '../shared/fanout-state.ts';
import { readLoopState } from '../shared/fanout-loop-side.ts';
import { eventsFile, readEvents } from '../shared/fanout-loop-events.ts';
import { auditJson, renderAudit, type AuditInput } from '../shared/fanout-audit.ts';
import { afterEndOf } from '../shared/fanout-after-end.ts';
import { homeOf, parseArgs, type FanoutDeps, type RunResult } from './fanout-state.ts';

export const AUDIT_USAGE = `usage: orchestra fanout audit <run> [--ticket <id>] [--all] [--json]
  (#717) read the Boucle's event journal of <run> (<fanout dir>/<run>/events.jsonl, one JSON line per decision of the loop and of the verbs record / open-point / choice / state set) and print
  — one timeline per ticket (the plan, its choices, heads, orders, wakes, replacements, reviews with their findings and downgrades, points, holds, refusals, merge or park and who must act),
  — then the run summary with EXACT counts: orders by type, wakes, replacements by role and reason, holds, deadlock breaks, refusals by reason, rule-3 downgrades, "as today" answers, pauses with their durations, parks, the human's commands.
  --ticket <id>  only that ticket's timeline, its own summary, and the WHOLE run's summary (a filter never changes the run's counts)   --all  keep the "still waiting" lines (skip / state / mail / wait start-end) in the timelines   --json  the same as one JSON document
  A count never reads prose: it counts events; a line the log said again (\`repeat\`) is counted once. \`journal-write-failed\` = the events the loop could not write (counted in loop.json: the journal cannot count its own gaps).
  Exit 1 when the run has no journal (a loop older than the journal never wrote one) or it cannot be read.`;

export function runAudit(args: string[], deps: FanoutDeps): RunResult {
  try {
    if (args.includes('--help') || args.includes('-h')) return { code: 0, stdout: `${AUDIT_USAGE}\n`, stderr: '' };
    const p = parseArgs(args, ['--ticket'], ['--json', '--all']);
    if (p.pos.length !== 1) throw new FanoutStateError(AUDIT_USAGE);
    const run = p.pos[0];
    const home = homeOf(deps.env);
    const file = eventsFile(home, run);
    if (!fs.existsSync(file)) throw new FanoutStateError(`[audit-no-journal] no events.jsonl for run ${run} (${file}): the loop that led it is older than the journal, or it never started — nothing to audit`);
    let read: ReturnType<typeof readEvents>;
    try { read = readEvents(file); } catch (e) { throw new FanoutStateError(`[audit-journal-unreadable] ${file} cannot be read: ${e instanceof Error ? e.message : String(e)}`); }
    const { events, bad } = read;
    const st = readState(stateFile(home, run));
    let journalFailed: AuditInput['journalFailed'] = null;
    try { journalFailed = readLoopState(home, run)?.loop.journalFailed ?? null; } catch { /* an unreadable loop.json must not hide the journal */ }
    let afterEnd: AuditInput['afterEnd'] = null;
    try { const ended = readLoopState(home, run)?.loop.ended; if (ended) afterEnd = afterEndOf(ended); } catch { /* the after-end count is evidence: never a gate on the audit */ }
    const tickets = Object.entries(st?.tickets ?? {}).map(([id, t]) => ({ id, title: titleOf(t.spec), status: t.status }));
    const input: AuditInput = { run, file, events, bad, journalFailed, afterEnd, tickets: st?.plan?.tickets?.length ? orderBy(tickets, st.plan.tickets) : tickets };
    const ticket = p.vals['--ticket'];
    const warn = bad ? `warning: ${bad} unreadable line(s) in ${file} (a torn write after a kill?) — counted, not read\n` : '';
    if (p.bools.has('--json')) return { code: 0, stdout: `${JSON.stringify(auditJson(input, ticket ? { ticket } : {}))}\n`, stderr: warn };
    return { code: 0, stdout: renderAudit(input, { ...(ticket ? { ticket } : {}), all: p.bools.has('--all') }), stderr: warn };
  } catch (e) {
    if (e instanceof FanoutStateError) return { code: 1, stdout: '', stderr: `${e.message}\n` };
    throw e;
  }
}
const titleOf = (spec: unknown): string | null => (typeof spec === 'string' && spec.trim() ? spec.trim().split('\n')[0].slice(0, 100) : null);
const orderBy = <T extends { id: string }>(rows: T[], order: string[]): T[] => [...rows].sort((a, b) => (order.indexOf(a.id) + 1 || 999) - (order.indexOf(b.id) + 1 || 999));
