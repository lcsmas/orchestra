// PROTOTYPE, throwaway: « what should a person read instead of the raw log? » Three variants inside the real NoAgentPane, ?variant=A|B|C (`pnpm run prototype:journal`).
//   A « Feed »: what changed, newest first.  B « By ticket »: pick a ticket, read its story.  C « What holds it up »: the chain of waits, then the run in chapters.
import { useEffect, useState, type ReactNode } from 'react';
import type { BoardRow, BoardView } from '../../shared/noagent-pane';
import { took } from '../../shared/boucle-timing';

type Tone = '' | 'ok' | 'bad' | 'warn';
interface Item { ts: string; tickets: string[]; text: string; tone: Tone; detail?: string; session: number }
type Ev = Record<string, any>;
const findLast = <T,>(xs: T[], f: (x: T) => boolean): T | undefined => [...xs].reverse().find(f);
export interface Journal { events: Ev[]; names: Record<string, string> }

const ms = (a: string, b: string): number => Math.max(0, Date.parse(b) - Date.parse(a));
const clock = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const plural = (n: number, s: string): string => `${n} ${s}${n === 1 ? '' : 's'}`;

/** The journal → sentences. What a pass repeats, retries or measures never becomes one. */
export function story(events: Ev[]): Item[] {
  const out: Item[] = [];
  const failed = new Set<string>();
  const seen: Record<string, Set<string>> = {};
  let session = 1, lastPass = 0, planned = 0, stopped = false;
  const add = (e: Ev, text: string, tone: Tone = '', detail?: string) => {
    const t = e.ticket ? [String(e.ticket)] : [];
    const p = findLast(out, (x) => x.text === text && x.detail === detail && x.tickets.length > 0 === t.length > 0 && ms(x.ts, e.ts) < 10_000);
    if (p) { for (const x of t) if (!p.tickets.includes(x)) p.tickets.push(x); return; }
    out.push({ ts: e.ts, tickets: t, text, tone, detail, session });
  };
  const fresh = (e: Ev): boolean => { const s = (seen[e.ticket] ??= new Set()); const h = String(e.head).slice(0, 7); if (s.has(h)) return false; s.add(h); return true; };
  for (const e of events) {
    if (typeof e.pass === 'number') {
      if (e.pass < lastPass) { session++; add({ ...e, ticket: undefined }, 'The Boucle started again', stopped ? 'ok' : ''); stopped = false; }
      lastPass = e.pass;
    }
    const r = String(e.reason ?? '');
    if (failed.has(e.ticket) && ['choice', 'mail', 'nominate', 'head'].includes(e.kind)) { failed.delete(e.ticket); if (e.kind !== 'head' && e.kind !== 'nominate') add(e, 'its agent is at work again'); }
    switch (e.kind) {
      case 'plan': if (Array.isArray(e.tickets)) planned = e.tickets.length; if (r === 'plan-accepted' && planned) add(e, `Plan ready: ${plural(planned, 'ticket')}`); break;
      case 'start': add(e, r === 'first-start' ? 'work started' : 'a new agent took over'); break;
      case 'hold': if (r === 'admission') add(e, 'start delayed: the computer is short of memory', 'warn'); break;
      case 'nominate': if (r === 'implementer-nominated') { const first = !seen[e.ticket]?.size; if (fresh(e)) add(e, first ? 'first version handed in' : 'new version handed in'); } break;
      case 'head': if (r === 'new-head' && fresh(e)) add(e, 'new version pushed'); break;
      case 'pr-open': add(e, `pull request #${e.pr} opened`); break;
      case 'review-brief': add(e, fresh(e) && r !== 'first-brief' ? 'review started on a new version' : 'review started'); break;
      case 'record': add(e, e.verdict === 'approve' ? 'approved by the reviewer' : 'the reviewer asks for changes', e.verdict === 'approve' ? 'ok' : 'warn', e.verdict === 'approve' ? undefined : [e.blocking && `${e.blocking} blocking`, e.major && `${e.major} major`, e.minor && `${e.minor} minor`].filter(Boolean).join(', ')); break;
      case 'order':
        if (/^ci-red/.test(r)) add(e, 'tests failed, back to its agent', 'warn', (e.checks ?? []).join(', '));
        else if (/conflict/.test(r)) add(e, 'conflicts with master, back to its agent', 'warn');
        else if (r === 'upstream-approved') add(e, 'a ticket it waited for is approved: its agent connects the two');
        else if (r === 'upstream-moved') add(e, 'a ticket it depends on changed: its agent updates');
        else if (r === 'nomination-owed' || r === 'no-state-change') add(e, 'no news: its agent was reminded', 'warn');
        break;
      case 'point-open': add(e, `${e.from ? `the agent of #${e.from}` : 'another agent'} reported a problem to fix in it`, 'warn'); break;
      case 'ci-rerun': add(e, 'tests failed once, run again'); break;
      case 'replace': add(e, 'its agent stopped answering and was replaced', 'warn'); break;
      case 'escalate': add(e, 'no progress: a person was told', 'warn'); break;
      case 'merge': add(e, `merged (PR #${e.pr})`, 'ok'); break;
      case 'adopt': if (/^merged|reconcile-verb/.test(r)) add(e, `merged${e.pr ? ` (PR #${e.pr})` : ''}`, 'ok'); break;
      case 'park': add(e, 'parked: a person must decide', 'bad', String(e.detail || r)); break;
      case 'unpark': case 'reopen': if (r !== 'refused') add(e, 'taken up again'); break;
      case 'drop': add(e, 'dropped: nothing to change'); break;
      case 'pause': add(e, `Everything paused${e.actor === 'host:memory' ? ': the computer is short of memory' : ''}`, 'warn'); break;
      case 'lift': add(e, `Work resumed${e.waitedMs ? ` after ${took(e.waitedMs)}` : ''}`); break;
      case 'error': if (r === 'start-failed') failed.add(e.ticket), add(e, 'its agent could not start', 'bad', String(e.error).split('. ')[0].replace(/\(run [0-9a-f-]{36} is closed\)/, '(the run was closed)')); break;
      case 'end':
        if (/^crashed/.test(r)) { stopped = true; add(e, 'The Boucle crashed', 'bad', r.replace(/^crashed: /, '')); }
        else if (e.phase === 'settled') add(e, 'The Boucle finished', 'ok');
        break;
    }
  }
  return out;
}

const STATE: Record<string, string> = { planned: 'not started yet', coding: 'its agent is writing it', fixing: 'its agent is correcting it', review: 'being reviewed', ci: 'tests are running', approved: 'approved, about to merge', parked: 'parked, a person must decide', merged: 'merged', dropped: 'dropped' };
const isOpen = (r: BoardRow): boolean => !['merged', 'dropped'].includes(r.state);

/** The board gives no timing to a ticket whose first start was delayed (no `start` event), so it stays « coding »: read the wait out of the loop's own turn. */
const fixRow = (r: BoardRow): BoardRow => { const m = r.state === 'coding' && /waits for CONNECT from ([^(]+)/.exec(r.turn); return m ? { ...r, state: 'waiting', waitsFor: m[1].split(',').map((x) => x.trim()) } : r; };

interface P { items: Item[]; board: BoardView; names: Record<string, string>; now: string; running: boolean }
const nameOf = (p: P, id: string): string => p.names[id] ?? p.board.rows.find((r) => r.ticket === id)?.title ?? '';
const Name = ({ p, id }: { p: P; id: string }) => <><b>{nameOf(p, id) || `#${id}`}</b>{nameOf(p, id) && <span className="pj-id">#{id}</span>}</>;
const list = (xs: ReactNode[]): ReactNode => xs.map((x, i) => <span key={i}>{i > 0 && (i === xs.length - 1 ? ' and ' : ', ')}{x}</span>);
const since = (p: P, r: BoardRow): string => { const s = p.board.timing?.tickets[r.ticket]?.segments.at(-1); return s ? took(ms(s.from, p.now)) : ''; };
/** Open tickets nobody else holds, and how many wait behind each (all the way down). */
const behind = (p: P, id: string, done = new Set<string>()): string[] => { for (const r of p.board.rows) if (isOpen(r) && r.waitsFor.includes(id) && !done.has(r.ticket)) { done.add(r.ticket); behind(p, r.ticket, done); } return [...done]; };
const heads = (p: P): BoardRow[] => p.board.rows.filter((r) => isOpen(r) && !r.waitsFor.length);

function VariantA(p: P) {
  const rows = [...p.items].reverse();
  const last = rows[0]?.ts ?? p.now;
  const gap = (a: string, b: string, k: string, text = 'nothing new') => ms(a, b) >= 15 * 60000 && <div key={k} className="pj-gap">{took(ms(a, b))} with {text}</div>;
  return (
    <section className="pj" data-testid="pj-a">
      <h2>What changed</h2>
      {p.running && <div className="pj-now">
        {heads(p).map((r) => { const w = behind(p, r.ticket); return <div key={r.ticket}><Name p={p} id={r.ticket} />: {STATE[r.state]}{since(p, r) && `, for ${since(p, r)}`}.{w.length > 0 && <span className="pj-dim"> {w.length === 1 ? '1 ticket waits' : `${w.length} tickets wait`} for it: {list(w.map((id) => nameOf(p, id) || `#${id}`))}.</span>}</div>; })}
      </div>}
      {p.running && gap(last, p.now, 'top')}
      {rows.flatMap((x, i) => [
        i > 0 && gap(x.ts, rows[i - 1].ts, `g${i}`),
        <div key={i} className={`pj-row${x.tickets.length ? '' : ' pj-run'}`}>
          <span className="pj-t">{clock(x.ts)}</span>
          <div>{x.tickets.length > 0 && <>{list(x.tickets.map((id) => <Name key={id} p={p} id={id} />))}: </>}<span className={x.tone && `pj-${x.tone}`}>{x.text}</span>{x.detail && <div className="pj-detail">{x.detail}</div>}</div>
        </div>,
      ])}
    </section>
  );
}

function VariantB(p: P) {
  const [sel, setSel] = useState<string>(heads(p)[0]?.ticket ?? p.board.rows[0]?.ticket ?? '');
  const mine = p.items.filter((x) => (sel ? x.tickets.includes(sel) : x.tickets.length === 0));
  const r = p.board.rows.find((x) => x.ticket === sel);
  const where = (x: BoardRow): string => x.waitsFor.length ? `waits for ${x.waitsFor.map((id) => nameOf(p, id) || `#${id}`).join(', ')}` : STATE[x.state] ?? x.state;
  const tone = (x: BoardRow): string => x.state === 'merged' ? 'pj-ok' : x.state === 'parked' ? 'pj-bad' : 'pj-dim';
  return (
    <section className="pj" data-testid="pj-b">
      <h2>The story of each ticket</h2>
      <div className="pj-b">
        <div className="pj-list">
          {p.board.rows.map((x) => <button type="button" key={x.ticket} className="pj-pick" aria-pressed={sel === x.ticket} onClick={() => setSel(x.ticket)}><div>{nameOf(p, x.ticket)}<span className="pj-id">#{x.ticket}</span></div><div className={`pj-small ${tone(x)}`}>{where(x)}</div></button>)}
          <button type="button" className="pj-pick" aria-pressed={!sel} onClick={() => setSel('')}><div>The Boucle itself</div><div className="pj-small">starts, stops and pauses</div></button>
        </div>
        <div className="pj-story">
          <b>{sel ? nameOf(p, sel) : 'The Boucle itself'}</b>
          {r?.title && <div className="pj-small">{r.title}</div>}
          <ol>
            {mine.map((x, i) => <li key={i} className={x.tone && `pj-${x.tone}`}><div style={{ color: 'var(--av-text)' }}>{x.text[0].toUpperCase() + x.text.slice(1)}{x.detail && <div className="pj-detail">{x.detail}</div>}</div><span className="pj-t">{clock(x.ts)}{i > 0 && ms(mine[i - 1].ts, x.ts) >= 60000 ? ` · ${took(ms(mine[i - 1].ts, x.ts))} later` : ''}</span></li>)}
            {r && isOpen(r) && <li className="pj-last"><div style={{ color: 'var(--av-text)' }}><b>Now: {where(r)}</b></div><span className="pj-t">{since(p, r) && `for ${since(p, r)}`}</span></li>}
          </ol>
        </div>
      </div>
    </section>
  );
}

function VariantC(p: P) {
  const drawn = new Set<string>();
  const node = (r: BoardRow, root: boolean): ReactNode => {
    if (drawn.has(r.ticket)) return null;
    drawn.add(r.ticket);
    const kids = p.board.rows.filter((x) => isOpen(x) && x.waitsFor.includes(r.ticket));
    const lastItem = findLast(p.items, (x) => x.tickets.includes(r.ticket) && !/could not start/.test(x.text));
    return (
      <div key={r.ticket} className={`pj-node${root ? ' pj-root' : ''}`}>
        <div className="pj-card">
          <div><Name p={p} id={r.ticket} /></div><span className="pj-t">{since(p, r)}</span>
          <div className="pj-dim">{root ? STATE[r.state] : 'waits for the one above'}{lastItem && `; last: ${lastItem.text}, ${clock(lastItem.ts)}`}</div>
        </div>
        {kids.length > 0 && <div className="pj-kids">{kids.map((k) => node(k, false))}</div>}
      </div>
    );
  };
  const sessions = [...new Set(p.items.map((x) => x.session))].map((s) => p.items.filter((x) => x.session === s)).reverse();
  const tix = (xs: Item[]) => [...new Set(xs.flatMap((x) => x.tickets))];
  return (
    <section className="pj" data-testid="pj-c">
      {heads(p).length > 0 && <><h2>What everything waits for</h2>{heads(p).map((r) => node(r, true))}</>}
      <h2 style={{ marginTop: 20 }}>So far</h2>
      {sessions.map((xs, i) => {
        const pick = (re: RegExp) => xs.filter((x) => re.test(x.text));
        const merged = tix(pick(/^merged/)), changes = pick(/asks for changes/).length, red = pick(/^tests failed, /).length, parked = tix(pick(/^parked/)), bad = xs.filter((x) => x.tone === 'bad' && !/^parked/.test(x.text));
        const pushed = tix(pick(/version (handed in|pushed)/));
        const end = sessions.length > 1 && i > 0 ? xs.at(-1)!.ts : p.running ? p.now : xs.at(-1)!.ts;
        return (
          <div key={i} className="pj-chap">
            <span className="pj-t">{clock(xs[0].ts)} to {i === 0 && p.running ? 'now' : clock(end)}<br />{took(ms(xs[0].ts, end))}</span>
            <div>
              {merged.length > 0 && <div><span className="pj-ok">Merged:</span> {list(merged.map((id) => <Name key={id} p={p} id={id} />))}</div>}
              {parked.length > 0 && <div><span className="pj-bad">Parked:</span> {list(parked.map((id) => <Name key={id} p={p} id={id} />))}</div>}
              {pushed.length > 0 && <div>New versions of {list(pushed.map((id) => nameOf(p, id) || `#${id}`))}</div>}
              {(changes > 0 || red > 0) && <div className="pj-dim">{[changes && `${plural(changes, 'review')} asked for changes`, red && `tests failed ${plural(red, 'time')}`].filter(Boolean).join(', ')}</div>}
              {bad.map((x, k) => <div key={k}><span className="pj-bad">{x.tickets.length ? `${plural(x.tickets.length, 'agent')} could not start` : x.text}</span><div className="pj-detail">{x.detail}</div></div>)}
              {!merged.length && !parked.length && !pushed.length && !changes && !red && !bad.length && <div className="pj-dim">Nothing new</div>}
            </div>
          </div>
        );
      })}
    </section>
  );
}

const VARIANTS = { A: ['Feed', VariantA], B: ['By ticket', VariantB], C: ['What holds it up', VariantC] } as const;
type Key = keyof typeof VARIANTS;
const q = () => new URLSearchParams(location.search);

export function PrototypeJournal({ board, now, running }: { board: BoardView; now: string; running: boolean }) {
  const [v, setV] = useState<Key>((q().get('variant') as Key) ?? 'A');
  const [j, setJ] = useState<Journal | null>(null);
  const [runs, setRuns] = useState<Array<{ id: string; label: string }>>([]);
  useEffect(() => { void fetch(`/proto/journal${location.search}`).then((r) => r.json()).then(setJ); }, [now]);
  useEffect(() => { void fetch('/proto/runs').then((r) => r.json()).then(setRuns); }, []);
  const set = (d: number) => setV((c) => { const ks = Object.keys(VARIANTS) as Key[]; const n = ks[(ks.indexOf(c) + d + ks.length) % ks.length]; const u = q(); u.set('variant', n); history.replaceState(null, '', `?${u}`); return n; });
  useEffect(() => {
    const on = (e: KeyboardEvent) => { if ((e.target as Element).closest?.('input,textarea,[contenteditable]')) return; if (e.key === 'ArrowLeft') set(-1); if (e.key === 'ArrowRight') set(1); };
    addEventListener('keydown', on);
    return () => removeEventListener('keydown', on);
  }, []);
  const ready = !!j;
  useEffect(() => { if (ready) document.querySelector('.pj')?.scrollIntoView(); }, [ready, v]);
  if (!j) return null;
  const V = VARIANTS[v][1];
  const at = runs.findIndex((r) => r.id === (q().get('run') ?? runs[0]?.id));
  return (
    <>
      <V items={story(j.events)} board={{ ...board, rows: board.rows.map(fixRow) }} names={j.names} now={now} running={running} />
      {(import.meta as any).env.DEV && <div className="pj-switch">
        <button type="button" aria-label="Previous variant" onClick={() => set(-1)}>←</button><span>{v} ({VARIANTS[v][0]})</span><button type="button" aria-label="Next variant" onClick={() => set(1)}>→</button>
        {runs.length > 0 && <button type="button" onClick={() => { const u = q(); u.set('variant', v); u.set('run', runs[(at + 1) % runs.length].id); location.search = `?${u}`; }}>Run: {runs[at]?.label ?? '?'}</button>}
      </div>}
    </>
  );
}
