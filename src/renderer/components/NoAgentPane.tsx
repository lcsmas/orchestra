// #612 — the pane of a NO-AGENT workspace: a dashboard of the fan-out run it owns (tickets read from the run journal) above its raw log. Host side: src/main/noagent-pane.ts; parsing: shared/noagent-pane.ts.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from '../store';
import { ago, lineTone, splitStamp, ticketLabel, type BoardRow, type LogView, type NoAgentPaneData, type RunReportView, type TicketState } from '../../shared/noagent-pane';
import { PrototypeSwitcher, VariantATable, VariantATile, VariantB, VariantC, useProto } from './NoAgentPane.prototype'; // PROTOTYPE, throwaway branch

const REFRESH_MS = 3000; // the cadence App.tsx already polls `runScriptStatus` at for a no-agent workspace
const STATE_LABEL: Record<TicketState, string> = { merged: 'merged', nominated: 'in review', started: 'in progress', parked: 'parked', planned: 'planned', dropped: 'dropped' };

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

function Tile({ k, v, bar, warn }: { k: string; v: string; bar?: number; warn?: boolean }) {
  return (
    <div className="av-noagent-tile">
      <span className="av-noagent-k">{k}</span>
      <span className={`av-noagent-v${warn ? ' av-noagent-v-warn' : ''}`}>{v}</span>
      {bar !== undefined && <span className="av-noagent-prog"><i style={{ width: `${Math.round(bar * 100)}%` }} /></span>}
    </div>
  );
}

function TicketTable({ rows, now }: { rows: BoardRow[]; now: string }) {
  return (
    <div className="av-noagent-tablewrap">
      <table className="av-noagent-table" data-testid="noagent-tickets">
        <thead>
          <tr><th>Ticket</th><th>Title</th><th>State</th><th>Who has the turn</th><th>Since</th><th>PR</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.ticket} data-ticket={r.ticket} data-state={r.state}>
              <td className="av-noagent-num">{r.ticket}</td>
              <td>
                {r.title}
                {r.why && r.state !== 'merged' && <div className="av-noagent-why">{r.why}</div>}
              </td>
              <td><span className={`av-noagent-state av-noagent-state-${r.state}`}>{STATE_LABEL[r.state]}</span></td>
              <td>{r.state === 'merged' ? '—' : r.turn}</td>
              <td className="av-noagent-num">{ago(r.since, now)}</td>
              <td className="av-noagent-num">{r.pr ? `#${r.pr}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function NoAgentPane({ workspaceId, isActive }: { workspaceId: string; isActive: boolean }) {
  const name = useStore((s) => s.workspaces.find((w) => w.id === workspaceId)?.name ?? '');
  const [data, setData] = useState<NoAgentPaneData | null>(null);
  const [failed, setFailed] = useState(false);
  const { variant, timing } = useProto(); // PROTOTYPE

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
      {b && timing && (() => {
        const tiles = (
          <div className="av-noagent-sum">
            {variant === 'A' && <VariantATile t={timing} />}
            <Tile k="Tickets merged" v={`${b.merged} / ${b.total}`} bar={b.total ? b.merged / b.total : 0} />
            <Tile k="In review" v={String(b.inReview)} />
            <Tile k="In implementation" v={String(b.inProgress)} />
            {b.parked > 0 && <Tile k="Parked" v={String(b.parked)} warn />}
            <Tile k="Errors retried" v={String(b.retried)} />
          </div>
        );
        if (variant === 'B') return <VariantB rows={b.rows} t={timing} />;
        if (variant === 'C') return <VariantC t={timing}><TicketTable rows={b.rows} now={data.now} /></VariantC>;
        return <>{tiles}<VariantATable rows={b.rows} t={timing} /></>;
      })()}
      <PrototypeSwitcher current={variant} />
      {data.log.report && <RunReport r={data.log.report} titles={Object.fromEntries((b?.rows ?? []).filter((x) => x.title).map((x) => [x.ticket, x.title]))} />}
      <details className="av-noagent-details" open={!b} key={b ? 'fanout' : 'script'}>
        <summary>{b ? 'Raw log (noise hidden)' : 'Last output'}</summary>
        <LogLines log={data.log} tail />
      </details>
    </div>
  );
}
