// #612 — the pane of a NO-AGENT workspace: a dashboard of the fan-out run it owns (tickets read from the run journal) above its raw log. Host side: src/main/noagent-pane.ts; parsing: shared/noagent-pane.ts.
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useStore } from '../store';
import { axisTicks, between, median, panWindow, phaseShares, timingEnd, took, zoomWindow, TIMING_PHASES, type FanoutLoopTiming, type PastFanoutLoop, type TimeWindow, type TimingPhase } from '../../shared/fanout-loop-timing';
import { waitTree, type StoryItem } from '../../shared/fanout-loop-story';
import { ago, lineTone, splitStamp, stateText, ticketLabel, type BoardRow, type BoardView, type LogView, type NoAgentPaneData, type RunReportView } from '../../shared/noagent-pane';

const REFRESH_MS = 3000;

function LogLines({ log, tail }: { log: LogView; tail: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true); // follow the newest line unless the human scrolled up
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && tail && stick.current) el.scrollTop = el.scrollHeight;
  }, [log, tail]);
  return (
    <div
      ref={ref}
      className="av-noagent-log"
      data-testid="noagent-log"
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {log.hidden > 0 && (
        <div className="av-noagent-ln av-noagent-noise" data-testid="noagent-noise">
          <span className="av-noagent-t" />
          <span>{log.hidden} Chromium noise line{log.hidden === 1 ? '' : 's'} hidden{log.cut ? ' (in the last part of the log)' : ''}</span>
        </div>
      )}
      {log.lines.length === 0 && <div className="av-noagent-ln av-noagent-noise"><span className="av-noagent-t" /><span>No output yet.</span></div>}
      {log.lines.map((l, i) => {
        const { t, rest } = splitStamp(l);
        return (
          <div key={i} className={`av-noagent-ln av-noagent-tone-${lineTone(rest) || 'plain'}`}>
            <span className="av-noagent-t">{t}</span>
            <span>{rest}</span>
          </div>
        );
      })}
    </div>
  );
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The closing report of `fanout run`, drawn from the JSON line of the log: what is left for a person first, the choices the agents took alone folded. */
function RunReport({ r, titles }: { r: RunReportView; titles: Record<string, string> }) {
  const ok = r.exit === 0;
  const ticket = (id: string) => (<><b>{ticketLabel(id)}</b>{titles[id] && <span className="av-noagent-rep-tt">{titles[id]}</span>}</>);
  const count = (n: number, label: string, tone: 'ok' | 'warn') => (
    <span className={n === 0 ? 'av-noagent-rep-zero' : `av-noagent-rep-${tone}`}><b>{n}</b> {label}</span>
  );
  return (
    <section className="av-noagent-rep" data-testid="noagent-report" data-exit={r.exit}>
      <div className="av-noagent-rep-head">
        <span className="av-noagent-rep-title"><span className={`av-noagent-dot av-noagent-rep-dot-${ok ? 'ok' : 'err'}`} />{ok ? 'Run finished' : 'Run ended unfinished'}</span>
        <span className="av-noagent-rep-sep" />
        {count(r.merged.length, 'merged', 'ok')}
        {count(r.parked.length, 'parked', 'warn')}
        {count(r.dropped.length, 'dropped', 'warn')}
        {count(r.unfinished.length, 'unfinished', 'warn')}
        <span className="av-noagent-rep-end">exit {r.exit}{r.passes !== null ? ` · ${plural(r.passes, 'pass', 'passes')}` : ''}</span>
      </div>
      {r.irreversible.map((c) => (
        <div key={c.n} className="av-noagent-rep-todo" data-testid="noagent-report-todo">
          <div className="av-noagent-rep-tag">For you to run · irreversible</div>
          <div className="av-noagent-rep-q">{c.question}</div>
          <div className="av-noagent-rep-a">{c.answer}</div>
          <div className="av-noagent-rep-ref">{ticketLabel(c.ticket)}{titles[c.ticket] ? ` ${titles[c.ticket]}` : ''}{c.pr !== null ? ` · PR #${c.pr}` : c.branch ? ` · ${c.branch}` : ''}</div>
        </div>
      ))}
      {r.parked.length > 0 && (
        <div className="av-noagent-rep-todo" data-testid="noagent-report-parked">
          <div className="av-noagent-rep-tag">Parked</div>
          {r.parked.map((p) => (
            <div key={p.ticket} className="av-noagent-rep-park">
              <div className="av-noagent-rep-tk">{ticket(p.ticket)}{p.cause && <span className="av-noagent-rep-cause">{p.cause}</span>}</div>
              {p.parts ? (
                <>
                  <div>{p.parts.what}</div>
                  <div className="av-noagent-rep-a">{p.parts.actor === 'loop' ? 'The loop' : p.parts.actor === 'ci' ? 'The CI' : `The ${p.parts.actor}`} owed it: {p.parts.owes}</div>
                  <div className="av-noagent-rep-quote"><span>Last statement{p.parts.statementBy ? ` · ${p.parts.statementBy}` : ''}</span>{p.parts.statement}</div>
                </>
              ) : <div className="av-noagent-rep-a">{p.reason}</div>}
            </div>
          ))}
        </div>
      )}
      {r.unfinished.length > 0 && (
        <div className="av-noagent-rep-todo">
          <div className="av-noagent-rep-tag">Unfinished</div>
          <div className="av-noagent-rep-a">{r.unfinished.map(ticketLabel).join(', ')}{r.reason ? ` — ${r.reason}` : ''}</div>
        </div>
      )}
      {r.dropped.length > 0 && (
        <div className="av-noagent-rep-todo">
          <div className="av-noagent-rep-tag">Dropped</div>
          <div className="av-noagent-rep-a">{r.dropped.map(ticketLabel).join(', ')}</div>
        </div>
      )}
      {r.choiceCount > 0 && (
        <details className="av-noagent-rep-fold" data-testid="noagent-report-choices">
          <summary><b>{plural(r.choiceCount, 'choice')} the agents took alone</b><span>{r.choices.map((g) => `${ticketLabel(g.ticket)} ×${g.items.length}`).join(' · ')}</span></summary>
          {r.choices.map((g) => (
            <div key={g.ticket} className="av-noagent-rep-grp">
              <div className="av-noagent-rep-gh">{ticket(g.ticket)}{g.pr !== null && <span>PR #{g.pr}</span>}</div>
              {g.items.map((c) => (
                <div key={c.n} className="av-noagent-rep-row">
                  <span className="av-noagent-rep-n">{c.n}</span>
                  <div>
                    <div className="av-noagent-rep-q">{c.question}</div>
                    <div className="av-noagent-rep-a">{c.answer}</div>
                  </div>
                </div>
              ))}
            </div>
          ))}
        </details>
      )}
      <details className="av-noagent-rep-fold">
        <summary><b>Raw JSON</b></summary>
        <pre className="av-noagent-rep-raw">{r.raw}</pre>
      </details>
    </section>
  );
}

function Tile({ k, v, bar, warn, sub }: { k: string; v: string; bar?: number; warn?: boolean; sub?: string }) {
  return (
    <div className="av-noagent-tile">
      <span className="av-noagent-k">{k}</span>
      <span className={`av-noagent-v${warn ? ' av-noagent-v-warn' : ''}`}>{v}</span>
      {bar !== undefined && <span className="av-noagent-prog"><i style={{ width: `${Math.round(bar * 100)}%` }} /></span>}
      {sub && <span className="av-noagent-sub">{sub}</span>}
    </div>
  );
}

const PHASE_LABEL: Record<TimingPhase, string> = { impl: 'Implementation', wait: 'Waiting (CI or another ticket)', review: 'Review', fix: 'Corrections', merge: 'Approved, waiting to merge' };
const clock = (iso: string): string => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** Where the tickets' time went, and this Boucle among the ones before it. */
function TimeSummary({ timing, end, total, past, board }: { timing: FanoutLoopTiming; end: string; total: number; past: PastFanoutLoop[]; board: BoardView }) {
  const shares = phaseShares(timing, end);
  const max = Math.max(1, total, ...past.map((p) => p.ms));
  const top = Math.max(...TIMING_PHASES.map((p) => shares[p])) || 1;
  const col = (key: string, ms: number, tickets: number, merged: number, start: string, current: boolean) => (
    <div key={key} className={current ? 'av-noagent-now' : undefined} title={`${new Date(start).toLocaleString()}: ${took(ms)}, ${merged}/${tickets} merged`}>
      <i style={{ height: `${Math.max(3, (ms / max) * 100)}%` }} />
      <span>{tickets}</span>
    </div>
  );
  return (
    <div className="av-noagent-time" data-testid="noagent-time">
      <div className="av-noagent-where">
        <span className="av-noagent-k">Where the tickets’ time went</span>
        {TIMING_PHASES.map((p) => (
          <div key={p} data-phase={p}>
            <span>{PHASE_LABEL[p]}</span>
            <span><i className={`av-noagent-ph-${p}`} style={{ width: `${(shares[p] / top) * 100}%` }} /></span>
            <b>{Math.round(shares[p] * 100)} %</b>
          </div>
        ))}
      </div>
      {past.length > 0 && timing.start && (
        <div className="av-noagent-past" data-testid="noagent-past">
          <span className="av-noagent-k">This Boucle and the {past.length === 1 ? 'one' : past.length} before</span>
          <div className="av-noagent-cols">
            {past.map((p) => col(p.id, p.ms, p.tickets, p.merged, p.start, false))}
            {col('now', total, board.total, board.merged, timing.start, true)}
          </div>
          <span className="av-noagent-sub">number under each bar = tickets · median before: {took(median(past.map((p) => p.ms)))}</span>
        </div>
      )}
    </div>
  );
}

/** One row per ticket on the run's clock. With no `timing` (a daemon older than this window) the rows keep everything but the bars. */
function TicketTimeline({ rows, timing, end, running }: { rows: BoardRow[]; timing: FanoutLoopTiming | null; end: string; running: boolean }) {
  const start = timing?.start ?? end;
  const span = Math.max(1, between(start, end));
  const ref = useRef<HTMLDivElement>(null);
  const [win, setWin] = useState<TimeWindow>(null);
  const drag = useRef<number | null>(null);
  const from = win?.from ?? 0;
  const len = win ? win.to - win.from : span;
  const pc = (ms: number): string => `${(ms / len) * 100}%`; // a length
  const at = (ms: number): string => pc(ms - from); // a place on the axis
  const ticks = timing ? axisTicks(len, from) : [];
  const trackOf = (e: Event | React.SyntheticEvent): DOMRect | null => (timing && (e.target as Element).closest('.av-noagent-track')?.getBoundingClientRect()) || null;
  const zoom = (factor: number) => setWin((w) => zoomWindow(w, span, factor, 0.5));
  // Ctrl + wheel (a trackpad pinch too) zooms at the pointer, a sideways wheel pans; native listener: React's wheel is passive and could not stop the page.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const r = trackOf(e);
      if (!r) return;
      const px = e.deltaMode === 1 ? 16 : 1;
      // a pinch sends deltas of 1–10, a wheel notch ~100: a strong rate for the first, a cap (×2.2 per event) for the second
      const side = e.shiftKey ? e.deltaX || e.deltaY : Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : 0;
      if (e.ctrlKey || e.metaKey) setWin((w) => zoomWindow(w, span, Math.exp(-Math.max(-40, Math.min(40, e.deltaY * px)) * 0.02), (e.clientX - r.left) / r.width));
      else if (side && win) setWin((w) => panWindow(w, span, ((side * px) / r.width) * len));
      else return;
      e.preventDefault();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });
  return (
    <div
      ref={ref}
      className={`av-noagent-tl${win ? ' av-noagent-zoomed' : ''}`}
      data-testid="noagent-tickets"
      onDoubleClick={(e) => { if (trackOf(e)) setWin(null); }}
      onPointerDown={(e) => { if (win && e.button === 0 && trackOf(e)) { drag.current = e.clientX; (e.target as Element).closest('.av-noagent-track')!.setPointerCapture(e.pointerId); } }}
      onPointerMove={(e) => {
        const x = drag.current;
        const w = ref.current?.querySelector('.av-noagent-track')?.getBoundingClientRect().width;
        if (x === null || !w) return;
        drag.current = e.clientX;
        setWin((v) => panWindow(v, span, ((x - e.clientX) / w) * len));
      }}
      onLostPointerCapture={() => { drag.current = null; }}
    >
      {timing && (
        <div className="av-noagent-legend">
          {TIMING_PHASES.map((p) => <span key={p}><i className={`av-noagent-ph-${p}`} />{PHASE_LABEL[p]}</span>)}
          <div className="av-noagent-zoom" title="Ctrl + wheel on the bars zooms at the pointer, drag moves, double-click shows everything">
            <button type="button" aria-label="Zoom out" disabled={!win} onClick={() => zoom(1 / 2)}>−</button>
            <button type="button" aria-label="Zoom in" onClick={() => zoom(2)}>+</button>
            <button type="button" disabled={!win} onClick={() => setWin(null)}>Fit</button>
          </div>
        </div>
      )}
      <div className="av-noagent-tlrow av-noagent-tlhead">
        <span>Ticket</span><span>State</span>
        <div className="av-noagent-track">{ticks.map((m) => <span key={m} style={{ left: at(m * 60000) }}>{m === 0 ? '0' : took(m * 60000)}</span>)}</div>
        <span>{running ? 'So far' : 'Took'}</span><span>PR</span>
      </div>
      {rows.map((r) => {
        const x = timing?.tickets[r.ticket];
        const open = r.state !== 'merged';
        const note = open ? [r.turn, r.why].filter(Boolean).join(' · ') : '';
        const chip = stateText(r.state, r.waitsFor);
        return (
          <div key={r.ticket} className="av-noagent-tlrow" data-ticket={r.ticket} data-state={r.state}>
            <div className="av-noagent-tlname">
              <div title={r.title}><span className="av-noagent-num">{ticketLabel(r.ticket)}</span> {r.title}</div>
              {note && <div className="av-noagent-why">{note}</div>}
            </div>
            <div><span className={`av-noagent-state av-noagent-state-${r.state}`} title={chip.awaited}>{chip.label}</span></div>
            <div className="av-noagent-track">
              {ticks.map((m) => <em key={m} style={{ left: at(m * 60000) }} />)}
              {x?.segments.map((s, i) => {
                const to = s.to ?? end;
                return <i key={i} className={`av-noagent-ph-${s.phase}`} data-phase={s.phase} title={`${PHASE_LABEL[s.phase]}: ${took(between(s.from, to))} (${clock(s.from)} → ${s.to || !running ? clock(to) : 'now'})`} style={{ left: at(between(start, s.from)), width: `max(2px, calc(${pc(between(s.from, to))} - 1px))` }} />;
              })}
            </div>
            <span className="av-noagent-num">{x ? took(between(x.start, x.end ?? end)) : '—'}</span>
            <span className="av-noagent-num">{r.pr ? `#${r.pr}` : ''}</span>
          </div>
        );
      })}
    </div>
  );
}

/** Said of a ticket nobody holds up. */
const DOING: Record<string, string> = { planned: 'not started yet', coding: 'its agent is writing it', fixing: 'its agent is correcting it', review: 'a reviewer is reading it', ci: 'its tests are running', approved: 'approved, about to merge', parked: 'parked: a person must decide' };
const andList = (xs: ReactNode[]): ReactNode => xs.map((x, i) => <Fragment key={i}>{i > 0 && (i === xs.length - 1 ? ' and ' : ', ')}{x}</Fragment>);
const nameOf = (b: BoardView, id: string): string => b.names?.[id] || b.rows.find((r) => r.ticket === id)?.title || '';
const TicketName = ({ b, id }: { b: BoardView; id: string }) => { const n = nameOf(b, id); return <span title={b.rows.find((r) => r.ticket === id)?.title || undefined}><b>{n || ticketLabel(id)}</b>{n && <span className="av-noagent-id">{ticketLabel(id)}</span>}</span>; };

/** What holds the run up: the open tickets, each above the ones that wait for it. */
function WaitTree({ b, end, running }: { b: BoardView; end: string; running: boolean }) {
  const nodes = waitTree(b.rows);
  if (nodes.length === 0) return null;
  return (
    <section className="av-noagent-sec" data-testid="noagent-waits">
      <h2>{!running ? 'Not finished' : nodes.some((n) => n.depth > 0) ? 'What everything waits for' : 'In progress'}</h2>
      {nodes.map(({ row: r, depth }) => {
        const seg = b.timing?.tickets[r.ticket]?.segments.at(-1);
        const last = b.story?.filter((x) => x.tickets.includes(r.ticket)).at(-1);
        const on = r.waitsFor.length > 0 && (r.state === 'waiting' || r.state === 'approved');
        return (
          <div key={r.ticket} className={`av-noagent-node${depth === 0 && running ? ' av-noagent-node-root' : ''}`} style={{ marginLeft: `min(${depth * 24}px, ${depth * 6}%)` }} data-ticket={r.ticket} data-depth={depth}>
            <TicketName b={b} id={r.ticket} />
            <span className="av-noagent-when">{running && seg && !seg.to ? took(between(seg.from, end)) : ''}</span>
            <div className="av-noagent-dim">
              {on ? <>{r.state === 'approved' ? 'approved, ' : ''}waits for {andList(r.waitsFor.map((id) => nameOf(b, id) || ticketLabel(id)))}</> : running || r.state === 'parked' ? DOING[r.state] ?? r.state : 'left open'}
              {last && r.state !== 'parked' && <> · {clock(last.ts)} {last.text}</>}
            </div>
          </div>
        );
      })}
    </section>
  );
}

const FEED_FIRST = 30;
const QUIET_MS = 15 * 60000;
/** What changed, newest first. */
function Feed({ b, story, now, running }: { b: BoardView; story: StoryItem[]; now: string; running: boolean }) {
  const [all, setAll] = useState(false);
  if (story.length === 0) return null;
  const items = [...story].reverse();
  const shown = all ? items : items.slice(0, FEED_FIRST);
  const quiet = (from: string, to: string) => between(from, to) >= QUIET_MS && <div className="av-noagent-quiet">{took(between(from, to))} with nothing new</div>;
  const day = (iso: string): string => new Date(iso).toDateString();
  return (
    <section className="av-noagent-sec" data-testid="noagent-feed">
      <h2>What changed</h2>
      {running && quiet(items[0].ts, now)}
      {shown.map((x, i) => (
        <Fragment key={`${x.ts}-${items.length - i}`}>
          {i > 0 && quiet(x.ts, items[i - 1].ts)}
          {day(x.ts) !== day(i > 0 ? items[i - 1].ts : now) && <div className="av-noagent-quiet">{new Date(x.ts).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}</div>}
          <div className={`av-noagent-item${x.tickets.length ? '' : ' av-noagent-item-run'}`}>
            <span className="av-noagent-when">{clock(x.ts)}</span>
            <div>
              {x.tickets.length > 0 && <>{andList(x.tickets.map((id) => <TicketName key={id} b={b} id={id} />))}: </>}
              <span className={x.tone ? `av-noagent-say-${x.tone}` : undefined}>{x.text}</span>
              {x.detail && <div className="av-noagent-dim">{x.detail}</div>}
            </div>
          </div>
        </Fragment>
      ))}
      {items.length > shown.length && <button type="button" className="av-noagent-more" onClick={() => setAll(true)}>Show the {items.length - shown.length} older</button>}
    </section>
  );
}

export function NoAgentPane({ workspaceId, isActive }: { workspaceId: string; isActive: boolean }) {
  const name = useStore((s) => { const w = s.workspaces.find((x) => x.id === workspaceId); return w ? w.spaceName ?? w.name : ''; });
  const [data, setData] = useState<NoAgentPaneData | null>(null);
  const [failed, setFailed] = useState(false);

  // Refresh while the workspace is open; a hidden pane asks for nothing.
  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    const load = () =>
      void window.orchestra
        .noAgentPane(workspaceId)
        .then((d) => { if (!cancelled) { setData(d); setFailed(false); } })
        .catch(() => { if (!cancelled) setFailed(true); });
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => { cancelled = true; clearInterval(t); };
  }, [workspaceId, isActive]);

  if (!data) {
    return <div className="av-noagent av-noagent-empty">{failed ? 'Could not read this workspace’s output.' : 'Reading the output of this workspace…'}</div>;
  }
  const b = data.board;
  const end = b?.end ?? null;
  const timing = b?.timing ?? null;
  const running = data.running && !end;
  const endAt = (timing && timingEnd(timing, { endedAt: end?.at ?? null, running, now: data.now })) || data.now;
  const total = timing?.start ? between(timing.start, endAt) : 0;
  return (
    <div className="av-noagent" data-testid="noagent-pane" data-kind={b ? 'fanout' : 'script'}>
      <div className="av-noagent-head">
        <span className={`av-noagent-chip${data.running ? ' av-noagent-live' : ''}`} data-testid="noagent-chip">
          <span className="av-noagent-dot" />
          {data.running ? 'Running' : 'Ended'}
        </span>
        <h1>{name}</h1>
        {data.command && <span className="av-noagent-cmd">{data.command}</span>}
        <span className="av-noagent-grow" />
        <div className="av-noagent-meta">
          {data.startedAt && <span>started {ago(data.startedAt, data.now)} ago</span>}
          {data.pid !== null && <span>pid {data.pid}</span>}
          {b && b.passes > 0 && <span>{b.passes} passes</span>}
          {end && <span>run over (exit {end.exit ?? '?'}){end.merged !== null ? ` · ${end.merged} merged` : ''}</span>}
        </div>
      </div>
      {b && (
        <>
          <div className="av-noagent-sum">
            {timing?.start && <Tile k={running ? 'Running for' : 'Took'} v={took(total)} sub={`${clock(timing.start)} → ${running ? 'now' : clock(endAt)}`} />}
            <Tile k="Tickets merged" v={`${b.merged} / ${b.total}`} bar={b.total ? b.merged / b.total : 0} />
            <Tile k="In review" v={String(b.inReview)} />
            <Tile k="In implementation" v={String(b.inProgress)} />
            {!!b.ci && <Tile k="CI running" v={String(b.ci)} />}
            {!!b.waiting && <Tile k="Waiting" v={String(b.waiting)} />}
            {b.parked > 0 && <Tile k="Parked" v={String(b.parked)} warn />}
            <Tile k="Errors retried" v={String(b.retried)} />
          </div>
          {timing && Object.keys(timing.tickets).length > 0 && <TimeSummary timing={timing} end={endAt} total={total} past={b.past ?? []} board={b} />}
          <TicketTimeline rows={b.rows} timing={timing} end={endAt} running={running} />
          <WaitTree b={b} end={endAt} running={running} />
        </>
      )}
      {data.log.report && <RunReport r={data.log.report} titles={Object.fromEntries((b?.rows ?? []).filter((x) => x.title).map((x) => [x.ticket, x.title]))} />}
      {b?.story && <Feed b={b} story={b.story} now={data.now} running={running} />}
      <details className="av-noagent-details" open={!b} key={b ? 'fanout' : 'script'}>
        <summary>{b ? 'Technical log' : 'Last output'}</summary>
        <LogLines log={data.log} tail />
      </details>
    </div>
  );
}
