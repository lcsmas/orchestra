// What happened in a Boucle, one plain sentence per change — a pure fold of the run journal (events.jsonl) beside `noagent-pane.ts`'s board.
// What a pass repeats, retries or measures never becomes a sentence: that is the technical log's. Prototype: branch prototype/boucle-journal (A + the tree of C).
import { took } from './fanout-loop-timing.ts';
import { ticketText } from './space-name.ts';

export type StoryTone = '' | 'ok' | 'warn' | 'bad';
export interface StoryItem {
  ts: string;
  /** Several = the same thing happened to each at the same moment; none = the Boucle itself. */
  tickets: string[];
  text: string;
  tone: StoryTone;
  detail?: string;
}
export interface Story {
  /** Oldest first, at most STORY_MAX. */
  items: StoryItem[];
  /** Highest pass of the loop process running now: a lower one = the loop was started again. */
  pass: number;
  /** Heads already told per ticket (7 chars): the loop journals the same one many times. */
  heads: Record<string, string[]>;
  /** Tickets whose agent could not start and has given no sign since. */
  failed: string[];
}
export const STORY_MAX = 300;
/** The same sentence about several tickets inside this is one line. */
const SAME_MOMENT_MS = 10_000;

export const emptyStory = (): Story => ({ items: [], pass: 0, heads: {}, failed: [] });

type Ev = Record<string, unknown>;
const txt = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
/** An error message for a person: its first sentence, ids cut to 8 characters. */
const firstSentence = (s: string): string => s.split(/\.\s/)[0].replace(/\b([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '$1').slice(0, 240);

const PARK_WHY: Record<string, string> = {
  deadline: 'no progress before its deadline',
  'ci-same-failure-twice': 'the same tests failed twice',
  disagreement: 'its agent and the reviewer disagree',
  'same-situation': 'the same problem came back',
  'upstream-parked': 'the ticket it waits for is parked',
};

/** Fold ONE journal event (mutates `s`). */
export function foldStory(s: Story, e: Ev): void {
  const ts = Number.isFinite(Date.parse(txt(e.ts))) ? txt(e.ts) : '';
  if (!ts) return;
  const reason = txt(e.reason);
  const id = txt(e.ticket);
  const say = (text: string, tone: StoryTone = '', detail = '', tickets = id ? [id] : []): void => {
    for (let i = s.items.length - 1; i >= 0 && Date.parse(ts) - Date.parse(s.items[i].ts) < SAME_MOMENT_MS; i--) {
      const x = s.items[i];
      if (x.text !== text || (x.detail ?? '') !== detail || !x.tickets.length !== !tickets.length) continue;
      for (const t of tickets) if (!x.tickets.includes(t)) x.tickets.push(t);
      return;
    }
    s.items.push({ ts, tickets, text, tone, ...(detail ? { detail } : {}) });
    if (s.items.length > STORY_MAX) s.items.splice(0, s.items.length - STORY_MAX);
  };
  const newHead = (): boolean => {
    const h = txt(e.head).slice(0, 7);
    const known = (s.heads[id] ??= []);
    if (!h || known.includes(h)) return false;
    known.push(h);
    return true;
  };

  if (e.kind === 'plan' && reason === 'state-initialised') Object.assign(s, emptyStory());
  if (typeof e.pass === 'number') {
    if (e.pass < s.pass) say('The Boucle was started again', '', '', []);
    s.pass = e.pass;
  }
  if (id && s.failed.includes(id) && ['choice', 'mail', 'nominate', 'head'].includes(txt(e.kind))) {
    s.failed = s.failed.filter((x) => x !== id);
    if (e.kind === 'choice' || e.kind === 'mail') say('its agent is at work again'); // a new version says it by itself
  }

  switch (e.kind) {
    case 'plan': if (reason === 'plan-accepted') say('The plan is ready'); return;
    case 'start': if (id) say(reason === 'first-start' ? 'work started' : 'its agent was started again'); return;
    case 'hold': if (reason === 'admission') say('start delayed: the computer is short of memory', 'warn'); return;
    case 'nominate': {
      if (reason !== 'implementer-nominated') return;
      const first = !s.heads[id]?.length;
      if (newHead()) say(first ? 'first version handed in' : 'new version handed in');
      return;
    }
    case 'head': if (reason === 'new-head' && newHead()) say('new version pushed'); return;
    case 'pr-open': say(`pull request #${num(e.pr)} opened`); return;
    case 'review-brief': newHead(); say(reason === 'first-brief' ? 'review started' : 'review started on the new version'); return;
    case 'record':
      if (e.verdict === 'approve') say('approved by the reviewer', 'ok');
      else say('the reviewer asks for changes', 'warn', (['blocking', 'major', 'minor'] as const).filter((k) => num(e[k])).map((k) => `${num(e[k])} ${k}`).join(', '));
      return;
    case 'order':
      if (reason === 'ci-red' || reason === 'ci-red-early') say('tests failed, back to its agent', 'warn', Array.isArray(e.checks) ? e.checks.filter((c) => typeof c === 'string').join(', ') : '');
      else if (reason === 'conflicting' || reason === 'merge-conflict') say('conflicts with the main branch, back to its agent', 'warn');
      else if (reason === 'upstream-approved') say('the ticket it waited for is approved: its agent connects the two');
      else if (reason === 'upstream-moved') say('a ticket it depends on changed: its agent updates');
      else if (reason === 'nomination-owed' || reason === 'no-state-change') say('no news: its agent was reminded', 'warn');
      return;
    case 'point-open': say(e.from ? `the agent of ${ticketText(txt(e.from))} reported a problem to fix in it` : 'an agent reported a problem to fix in it', 'warn'); return;
    case 'ci-rerun': say('tests failed once and run again'); return;
    case 'replace': say(e.role === 'reviewer' ? 'its reviewer stopped answering and was replaced' : 'its agent stopped answering and was replaced', 'warn'); return;
    case 'escalate': say('no progress: a person was told', 'warn'); return;
    case 'merge': say(num(e.pr) ? `merged (PR #${num(e.pr)})` : 'merged', 'ok'); return;
    case 'adopt': if (reason === 'merged-on-forge' || reason === 'merged-outside-the-loop' || reason === 'reconcile-verb') say(num(e.pr) ? `merged (PR #${num(e.pr)})` : 'merged', 'ok'); return;
    case 'park': say('parked: a person must decide', 'bad', PARK_WHY[reason] ?? firstSentence(txt(e.detail) || reason)); return;
    case 'unpark': case 'reopen': if (reason !== 'refused') say('taken up again'); return;
    case 'drop': say('dropped: nothing to change'); return;
    case 'pause': say(`Everything paused${e.actor === 'host:memory' ? ': the computer is short of memory' : ''}`, 'warn', '', []); return;
    case 'lift': say(`Work resumed${num(e.waitedMs) ? ` after ${took(num(e.waitedMs))}` : ''}`, '', '', []); return;
    case 'error':
      if (reason !== 'start-failed' || !id) return;
      if (!s.failed.includes(id)) s.failed.push(id);
      say('its agent could not start', 'bad', firstSentence(txt(e.error)));
      return;
    case 'end':
      if (e.phase === 'settled') say(num(e.parked) ? `The Boucle finished, ${plural(num(e.parked), 'ticket')} parked` : 'The Boucle finished', num(e.parked) ? 'warn' : 'ok', '', []);
      else if (e.phase === 'release' && /^crashed/.test(reason)) say('The Boucle crashed', 'bad', firstSentence(reason.replace(/^crashed:\s*/, '')), []);
      else if (e.phase === 'release' && /^loop-dead/.test(reason)) say('The Boucle stopped answering', 'bad', '', []);
      else if (e.phase === 'exit' && reason === 'exit' && num(e.exit)) say('The Boucle stopped before the end', 'bad', '', []);
      return;
    default:
  }
}

export interface WaitNode<R> { row: R; depth: number }
/** The open tickets as a tree: the ones nobody holds up first, each followed by those that wait for it. Every open ticket comes once, even in a circle of waits. */
export function waitTree<R extends { ticket: string; state: string; waitsFor: string[] }>(rows: R[]): Array<WaitNode<R>> {
  const open = rows.filter((r) => r.state !== 'merged' && r.state !== 'dropped');
  const ids = new Set(open.map((r) => r.ticket));
  const out: Array<WaitNode<R>> = [];
  const seen = new Set<string>();
  const put = (row: R, depth: number): void => {
    if (seen.has(row.ticket)) return;
    seen.add(row.ticket);
    out.push({ row, depth });
    for (const r of open) if (r.waitsFor.includes(row.ticket)) put(r, depth + 1);
  };
  for (const r of open) if (!r.waitsFor.some((x) => ids.has(x))) put(r, 0);
  for (const r of open) put(r, 0);
  return out;
}
